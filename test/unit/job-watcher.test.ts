import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { DEFAULT_ORACLE_CONFIG } from "../../extensions/oracle/config.ts";
import {
  JobWatcher,
  createJobRecord,
  getJobJsonPath,
  listJobs,
  pruneExpiredJobs,
  writeJsonAtomic,
  type OracleJob,
} from "../../extensions/oracle/jobs.ts";
import { verifiedStartToken, oracleDir, withDeadline } from "../support.ts";

function createIdleTracker() {
  let resolveIdle: (() => void) | undefined;
  return {
    onActiveCountChange: (count: number) => {
      if (count === 0) {
        resolveIdle?.();
        resolveIdle = undefined;
      }
    },
    waitUntilIdle: (watcher: JobWatcher, timeoutMs = 5_000): Promise<void> =>
      watcher.activeCount === 0
        ? Promise.resolve()
        : withDeadline(
            new Promise<void>((resolve) => {
              resolveIdle = resolve;
            }),
            timeoutMs,
            () => assert.fail("watcher did not untrack to idle"),
          ),
  };
}

function writeJobState(jobDir: string, job: OracleJob, patch: Partial<OracleJob>): Promise<void> {
  return writeFile(
    getJobJsonPath(jobDir),
    JSON.stringify({ ...job, ...patch } satisfies OracleJob),
  );
}

await test("session startup shares one scanned job snapshot across pruning and watching", async (t) => {
  const root = await oracleDir(t, "oracle-shared-snapshot-");

  const oldCompleted = new Date(Date.now() - 40 * 86_400_000).toISOString();
  const [{ job: expired, jobDir: expiredDir }, { job: snapshotJob, jobDir: snapshotDir }] =
    await Promise.all([
      createJobRecord({
        provider: "chatgpt",
        tier: "instant",
        cwd: join(root, "proj-a"),
        sessionId: "sess-shared-prune",
        prompt: "Expired run",
        config: DEFAULT_ORACLE_CONFIG,
      }),
      createJobRecord({
        provider: "grok",
        mode: "fast",
        cwd: join(root, "proj-b"),
        sessionId: "sess-shared-watch",
        prompt: "Snapshot completion",
        config: DEFAULT_ORACLE_CONFIG,
      }),
    ]);

  await Promise.all([
    writeJobState(expiredDir, expired, {
      status: "complete",
      phase: "complete",
      completedAt: oldCompleted,
    }),
    writeJobState(snapshotDir, snapshotJob, {
      status: "running",
      phase: "awaiting_response",
    }),
  ]);

  const snapshot = listJobs({ includeAllProjects: true });
  const completedSnapshotJob: OracleJob = {
    ...snapshotJob,
    status: "complete",
    phase: "complete",
    completedAt: new Date().toISOString(),
  };
  const shared = snapshot.map((job) => (job.id === snapshotJob.id ? completedSnapshotJob : job));

  await rm(expiredDir, { recursive: true, force: true });
  assert.equal(await pruneExpiredJobs(DEFAULT_ORACLE_CONFIG, undefined, shared), 1);

  const delivered: string[] = [];
  const watcher = new JobWatcher({
    sessionId: "sess-shared-watch",
    onJobTerminal: (job) => {
      delivered.push(`${job.id}:${job.status}`);
    },
  });
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(() => watcher.dispose());

  await watcher.syncSessionJobs(shared);
  assert.deepEqual(delivered, [`${snapshotJob.id}:complete`]);
  assert.equal(watcher.isWatching, false);
});

await test("JobWatcher stays idle with no jobs and retries failed deliveries across restart sync and live watch", async (t) => {
  const root = await oracleDir(t, "oracle-watcher-delivery-");

  const delivered: string[] = [];
  const errors: unknown[] = [];
  let failOnce = false;
  const deliveries = new EventEmitter();
  const idle = createIdleTracker();
  const watcher = new JobWatcher({
    sessionId: "sess-restart",
    livenessIntervalMs: 25,
    onActiveCountChange: idle.onActiveCountChange,
    onJobTerminal: async (job) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("transient delivery failure");
      }
      delivered.push(`${job.id}:${job.status}`);
      deliveries.emit(job.id);
    },
    onError: (err) => errors.push(err),
  });
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(() => watcher.dispose());

  await watcher.syncSessionJobs();
  assert.equal(watcher.activeCount, 0);
  assert.equal(watcher.isWatching, false);

  const [{ job: finishedJob, jobDir: finishedDir }, { job: liveJob, jobDir: liveDir }, selfToken] =
    await Promise.all([
      createJobRecord({
        provider: "chatgpt",
        tier: "instant",
        cwd: root,
        sessionId: "sess-restart",
        prompt: "Finished offline",
        config: DEFAULT_ORACLE_CONFIG,
      }),
      createJobRecord({
        provider: "grok",
        mode: "fast",
        cwd: root,
        sessionId: "sess-restart",
        prompt: "Live run",
        config: DEFAULT_ORACLE_CONFIG,
      }),
      verifiedStartToken(process.pid),
    ]);

  await writeJobState(finishedDir, finishedJob, {
    status: "complete",
    phase: "complete",
    completedAt: new Date().toISOString(),
  });
  await writeJobState(liveDir, liveJob, {
    status: "running",
    phase: "awaiting_response",
    workerPid: process.pid,
    workerStartToken: selfToken,
  });

  failOnce = true;
  await watcher.syncSessionJobs();
  assert.equal(errors.length, 1);
  assert.equal(delivered.length, 0);

  await watcher.syncSessionJobs();
  assert.deepEqual(delivered, [`${finishedJob.id}:complete`]);
  assert.equal(watcher.isWatching, true);

  const secondDelivered = once(deliveries, liveJob.id);
  failOnce = true;
  await writeJsonAtomic(getJobJsonPath(liveDir), {
    ...liveJob,
    status: "complete",
    phase: "complete",
    completedAt: new Date().toISOString(),
  } satisfies OracleJob);

  await withDeadline(secondDelivered, 10_000, () => assert.fail("live completion not delivered"));
  await idle.waitUntilIdle(watcher);
  assert.equal(delivered.length, 2);
  assert.equal(errors.length, 2);
  assert.equal(watcher.activeCount, 0);
  assert.equal(watcher.isWatching, false);
});

await test("JobWatcher liveness sweep reconciles a SIGKILL-terminated worker", async (t) => {
  const root = await oracleDir(t, "oracle-watcher-sigkill-");

  const sigkillDelivered = Promise.withResolvers<OracleJob>();
  const idle = createIdleTracker();
  const watcher = new JobWatcher({
    sessionId: "sess-sigkill",
    livenessIntervalMs: 20,
    onActiveCountChange: idle.onActiveCountChange,
    onJobTerminal: (job) => sigkillDelivered.resolve(job),
    onError: sigkillDelivered.reject,
  });
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(() => watcher.dispose());

  const dummyWorker = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
  });
  cleanup.defer(async () => {
    if (dummyWorker.exitCode === null && dummyWorker.signalCode === null) {
      const exited = once(dummyWorker, "exit");
      dummyWorker.kill("SIGKILL");
      await exited;
    }
  });
  const pid = dummyWorker.pid;
  assert.ok(pid !== undefined && pid !== 0);

  const [dummyToken, { job: killedJob, jobDir: killedDir }] = await Promise.all([
    verifiedStartToken(pid),
    createJobRecord({
      provider: "chatgpt",
      tier: "instant",
      cwd: root,
      sessionId: "sess-sigkill",
      prompt: "Silent SIGKILL death",
      config: DEFAULT_ORACLE_CONFIG,
    }),
  ]);
  await writeJobState(killedDir, killedJob, {
    status: "running",
    phase: "awaiting_response",
    workerPid: pid,
    workerStartToken: dummyToken,
  });

  watcher.track(killedJob.id);
  assert.equal(watcher.isWatching, true);
  process.kill(pid, "SIGKILL");
  await once(dummyWorker, "exit");

  const reconciledKill = await withDeadline(sigkillDelivered.promise, 10_000, () =>
    assert.fail("SIGKILL worker not reconciled"),
  );
  await idle.waitUntilIdle(watcher);
  assert.equal(reconciledKill.status, "failed");
  assert.equal(watcher.isWatching, false);
});

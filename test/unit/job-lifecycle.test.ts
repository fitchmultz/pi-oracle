import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import fs, { readFile, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { DEFAULT_ORACLE_CONFIG } from "../../extensions/oracle/config.ts";
import {
  cancelJob,
  claimJobNotification,
  cleanJobDir,
  getCancelMarkerPath,
  getJobDir,
  getJobJsonPath,
  getWorkerLockPath,
  isJobWorkerAlive,
  isTrackedProcessAlive,
  pruneExpiredJobs,
  readJob,
  reconcileDeadWorker,
  spawnDetachedWorker,
  writeJsonAtomic,
  writeTextAtomic,
  type OracleJob,
} from "../../extensions/oracle/jobs.ts";
import { seedJob } from "../job-fixture.ts";
import { mockStartTokenQuery, oracleDir, parseRecord, verifiedStartToken } from "../support.ts";

await test("claimJobNotification grants exactly one winner under concurrent claims", async (t) => {
  const root = await oracleDir(t, "oracle-notify-claim-");
  const { jobDir } = await seedJob({ cwd: root, prompt: "Claim target" });

  const claims = await Promise.all([
    claimJobNotification(jobDir),
    claimJobNotification(jobDir),
    claimJobNotification(jobDir),
  ]);
  assert.equal(claims.filter(Boolean).length, 1);
});

await test("reconcileDeadWorker fails dead or stale unlaunched jobs and removes dead archives", async (t) => {
  const root = await oracleDir(t, "oracle-reconcile-dead-");
  const externalArchive = join(root, "retained-context.tar.zst");
  await writeFile(externalArchive, "context-bytes");
  const oldCreation = new Date(Date.now() - 60 * 60_000).toISOString();

  const [{ job: deadJob }, { job: freshUnlaunched }, { job: staleUnlaunched }] = await Promise.all([
    seedJob({
      provider: "chatgpt",
      tier: "pro",
      cwd: join(root, "proj-a"),
      prompt: "Dead worker",
      archivePath: externalArchive,
      status: "running",
      phase: "awaiting_response",
      workerPid: process.pid,
      workerStartToken: "wrong-boot-token",
    }),
    seedJob({
      provider: "grok",
      mode: "expert",
      cwd: join(root, "proj-b"),
      prompt: "Freshly queued",
    }),
    seedJob({
      provider: "grok",
      mode: "expert",
      cwd: join(root, "proj-b"),
      prompt: "Never started",
      createdAt: oldCreation,
      updatedAt: oldCreation,
    }),
  ]);

  const reconciled = await reconcileDeadWorker(deadJob);
  assert.equal(reconciled.status, "failed");
  assert.match(reconciled.error ?? "", /exited unexpectedly/i);
  assert.equal(existsSync(externalArchive), false, "reconciliation must remove the archive");
  assert.equal((await cleanJobDir(deadJob.id)).removed, true);

  assert.equal(
    (await reconcileDeadWorker(freshUnlaunched)).status,
    "queued",
    "a new record is still within its launch grace window",
  );
  const reconciledNoPid = await reconcileDeadWorker(staleUnlaunched);
  assert.equal(reconciledNoPid.status, "failed");
  assert.match(reconciledNoPid.error ?? "", /never started/i);
});

await test("cleanJobDir, cancelJob, and pruneExpiredJobs respect live and terminal job states", async (t) => {
  const root = await oracleDir(t, "oracle-liveness-");
  const selfToken = await verifiedStartToken(process.pid);
  const cwd = join(root, "proj-a");

  const [{ job: liveJob }, { job: completedJob }, { job: expiredJob }] = await Promise.all([
    seedJob({
      cwd,
      prompt: "Live job",
      status: "running",
      phase: "awaiting_response",
      workerPid: process.pid,
      workerStartToken: selfToken,
    }),
    seedJob({
      cwd,
      prompt: "Completed job",
      status: "complete",
      completedAt: new Date().toISOString(),
    }),
    seedJob({
      cwd,
      prompt: "Expired run",
      status: "complete",
      ageMs: 40 * 86_400_000,
    }),
  ]);

  assert.equal((await cleanJobDir(liveJob.id)).removed, false);

  const directCancel = await cancelJob(completedJob.id);
  assert.equal(directCancel.status, "complete");
  assert.equal(existsSync(getCancelMarkerPath(getJobDir(completedJob.id))), false);

  assert.equal(await pruneExpiredJobs(DEFAULT_ORACLE_CONFIG), 1);
  assert.equal(readJob(expiredJob.id), undefined);
  assert.ok(readJob(liveJob.id));
  assert.ok(readJob(completedJob.id));
});

await test("dead-worker reconciliation records a retained archive cleanup warning", async (t) => {
  const root = await oracleDir(t, "oracle-reconcile-archive-");
  const archivePath = join(root, "retained-context.tar.zst");
  await writeFile(archivePath, "context");
  const { job, jobDir } = await seedJob({
    cwd: root,
    prompt: "Check cleanup failure",
    archivePath,
  });
  await writeTextAtomic(getCancelMarkerPath(jobDir), "\n");

  await using cleanup = new AsyncDisposableStack();
  const remove = fs.rm;
  t.mock.method(
    fs,
    "rm",
    (path: Parameters<typeof remove>[0], options?: Parameters<typeof remove>[1]) =>
      path === archivePath
        ? Promise.reject(Object.assign(new Error("Permission denied"), { code: "EACCES" }))
        : remove(path, options),
  );
  syncBuiltinESMExports();
  cleanup.defer(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  const reconciled = await reconcileDeadWorker(job);
  assert.equal(reconciled.status, "cancelled");
  assert.match(
    reconciled.error ?? "",
    /^Cancelled by user\. Could not remove retained Oracle archive/,
  );
  assert.deepEqual(readJob(job.id), reconciled);
  assert.equal(existsSync(archivePath), true);
});

await test("dead-worker reconciliation preserves cancellation acknowledged during archive removal", async (t) => {
  const root = await oracleDir(t, "oracle-reconcile-cancel-");
  const archivePath = join(root, "retained-context.tar.zst");
  await writeFile(archivePath, "context");
  const { job: stale } = await seedJob({
    cwd: root,
    prompt: "Cancel during archive removal",
    archivePath,
    createdAt: new Date(0).toISOString(),
  });

  await using cleanup = new AsyncDisposableStack();
  const remove = fs.rm;
  const paused = Promise.withResolvers<undefined>();
  const resume = Promise.withResolvers<undefined>();
  let intercepted = false;
  t.mock.method(fs, "rm", async (...args: Parameters<typeof remove>) => {
    if (!intercepted && args[0] === archivePath) {
      intercepted = true;
      paused.resolve(undefined);
      await resume.promise;
    }
    return remove(...args);
  });
  syncBuiltinESMExports();
  cleanup.defer(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  const reconciling = reconcileDeadWorker(stale);
  cleanup.defer(async () => {
    resume.resolve(undefined);
    await Promise.allSettled([reconciling]);
  });
  await Promise.race([
    paused.promise,
    reconciling.then(() => assert.fail("reconciliation never reached archive removal")),
  ]);

  const cancelled = await cancelJob(stale.id);
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.error, "Cancelled by user.");
  assert.equal(existsSync(archivePath), false);
  resume.resolve(undefined);
  assert.deepEqual(await reconciling, cancelled);
  assert.deepEqual(readJob(stale.id), cancelled);
});

await test("a paused launcher survives reconciliation but cannot overwrite cancellation", async (t) => {
  const root = await oracleDir(t, "oracle-cancel-launch-");
  const { job: stale, jobDir } = await seedJob({
    cwd: root,
    prompt: "Cancel during launch",
    createdAt: new Date(0).toISOString(),
  });
  const workerPath = join(root, "waiting-worker.mjs");
  await writeFile(
    workerPath,
    'process.once("message", () => process.exit(0));\nprocess.once("disconnect", () => process.exit(0));\n',
  );

  await using cleanup = new AsyncDisposableStack();
  const rename = fs.rename;
  const paused = Promise.withResolvers<{ pid: number; startToken: string }>();
  const resume = Promise.withResolvers<undefined>();
  let intercepted = false;
  t.mock.method(
    fs,
    "rename",
    async (from: Parameters<typeof rename>[0], to: Parameters<typeof rename>[1]) => {
      if (!intercepted && to === getJobJsonPath(jobDir)) {
        intercepted = true;
        const record = parseRecord(await readFile(from, "utf8"));
        const pid = record["workerPid"];
        const startToken = record["workerStartToken"];
        assert.ok(typeof pid === "number");
        assert.ok(typeof startToken === "string");
        paused.resolve({ pid, startToken });
        await resume.promise;
      }
      return rename(from, to);
    },
  );
  syncBuiltinESMExports();
  cleanup.defer(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  const launching = spawnDetachedWorker(workerPath, jobDir);
  const settledLaunch = Promise.allSettled([launching]);
  cleanup.defer(async () => {
    resume.resolve(undefined);
    await settledLaunch;
  });

  const identity = await Promise.race([
    paused.promise,
    launching.then(() => assert.fail("launcher never reached its job.json rename")),
  ]);
  assert.equal(readJob(stale.id)?.workerPid, undefined);
  assert.equal(
    await isJobWorkerAlive(stale),
    true,
    "a publishing job still occupies its queue slot",
  );
  assert.equal((await reconcileDeadWorker(stale)).status, "queued");

  const cancelled = await cancelJob(stale.id);
  assert.equal(cancelled.status, "cancelled");
  resume.resolve(undefined);
  await settledLaunch;
  assert.deepEqual(readJob(stale.id), cancelled);
  await assert.rejects(launching, /Oracle worker launch cancelled/);
  assert.equal(await isTrackedProcessAlive(identity.pid, identity.startToken), false);
});

await test("Windows preserves live jobs and refuses cancellation when worker creation time is unavailable", async (t) => {
  mockStartTokenQuery(t, "win32", async () => {
    throw new Error("creation-time query failed");
  });
  const root = await oracleDir(t, "oracle-win-job-");
  const { job, jobDir } = await seedJob({ cwd: root, prompt: "live Windows worker" });
  const lockPath = getWorkerLockPath(jobDir);

  for (const token of ["win32:639000000000000001", undefined]) {
    const running: OracleJob = {
      ...job,
      status: "running",
      phase: "awaiting_response",
      workerPid: process.pid,
      workerStartToken: token,
    };
    await writeJsonAtomic(getJobJsonPath(jobDir), running);
    assert.equal(await isJobWorkerAlive(running), true);
    assert.equal((await reconcileDeadWorker(running)).status, "running");
    await assert.rejects(cancelJob(job.id), /process identity could not be verified/);
    assert.equal(readJob(job.id)?.status, "running");

    await writeFile(
      lockPath,
      JSON.stringify({ pid: process.pid, startToken: token, nonce: "live-owner" }),
    );
    const withLockOnly = { ...running };
    delete withLockOnly.workerPid;
    delete withLockOnly.workerStartToken;
    await writeJsonAtomic(getJobJsonPath(jobDir), withLockOnly);
    assert.equal((await reconcileDeadWorker(withLockOnly)).status, "running");
  }
});

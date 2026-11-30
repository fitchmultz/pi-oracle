import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { hasProviderAuthState, isTransientNavigationError, readProviderAuthMeta } from "../extensions/oracle/auth.ts";
import { DEFAULT_ORACLE_CONFIG, getOracleStateMetaPath, getOracleStatePath } from "../extensions/oracle/config.ts";
import {
  JobWatcher,
  cancelJob,
  claimJobNotification,
  cleanJobDir,
  createJobRecord,
  listJobs,
  pruneExpiredJobs,
  readJob,
  reconcileDeadWorker,
  resolveJobByIdOrPrefix,
  spawnDetachedWorker,
  writeJsonAtomic,
  getJobJsonPath,
  type OracleJob,
} from "../extensions/oracle/jobs.ts";
import { runWorkerJob } from "../extensions/oracle/worker.ts";

const WORKER_SCRIPT = fileURLToPath(new URL("../extensions/oracle/worker.ts", import.meta.url));

test("auth helpers read saved state/meta and classify transient CDP navigation errors", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-auth-rt-"));
  const prevData = process.env.PI_ORACLE_DATA_DIR;
  process.env.PI_ORACLE_DATA_DIR = join(root, "oracle-data");
  t.after(async () => {
    if (prevData === undefined) delete process.env.PI_ORACLE_DATA_DIR;
    else process.env.PI_ORACLE_DATA_DIR = prevData;
    await rm(root, { recursive: true, force: true });
  });

  assert.equal(hasProviderAuthState("chatgpt"), false);
  assert.equal(readProviderAuthMeta("chatgpt"), undefined);

  const statePath = getOracleStatePath("chatgpt");
  const metaPath = getOracleStateMetaPath("chatgpt");
  await mkdir(join(root, "oracle-data", "state"), { recursive: true });
  await writeFile(statePath, JSON.stringify({ cookies: [{ name: "sid", value: "1" }] }));
  await writeFile(
    metaPath,
    JSON.stringify({
      provider: "chatgpt",
      authenticatedAt: "2026-11-30T15:00:00.000Z",
      userAgent: "Mozilla/5.0 TestChrome/158",
      accountHint: "user@example.com",
    }),
  );

  assert.equal(hasProviderAuthState("chatgpt"), true);
  const meta = readProviderAuthMeta("chatgpt");
  assert.equal(meta?.accountHint, "user@example.com");
  assert.equal(meta?.userAgent, "Mozilla/5.0 TestChrome/158");

  assert.equal(isTransientNavigationError(new Error("Execution context was destroyed")), true);
  assert.equal(isTransientNavigationError(new Error("Inspected target navigated or closed")), true);
  assert.equal(isTransientNavigationError(new Error("Browser closed by user")), false);
});

test("jobs support atomic O_EXCL notification claims, prefix resolution, dead-worker reconciliation, and pruning", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-jobs-rt-"));
  const prevJobs = process.env.PI_ORACLE_JOBS_DIR;
  process.env.PI_ORACLE_JOBS_DIR = join(root, "jobs");
  t.after(async () => {
    if (prevJobs === undefined) delete process.env.PI_ORACLE_JOBS_DIR;
    else process.env.PI_ORACLE_JOBS_DIR = prevJobs;
    await rm(root, { recursive: true, force: true });
  });

  const { job: jobA, jobDir: dirA } = await createJobRecord({
    id: "aaaa1111-0000-4000-8000-000000000001",
    provider: "chatgpt",
    tier: "pro",
    cwd: join(root, "proj-a"),
    sessionId: "sess-1",
    prompt: "Review architecture",
    config: DEFAULT_ORACLE_CONFIG,
  });

  const { job: jobB } = await createJobRecord({
    id: "bbbb2222-0000-4000-8000-000000000002",
    provider: "grok",
    mode: "expert",
    cwd: join(root, "proj-b"),
    sessionId: "sess-2",
    prompt: "Check edge cases",
    config: DEFAULT_ORACLE_CONFIG,
  });

  // Prefix resolution respects project scope.
  assert.equal(resolveJobByIdOrPrefix("aaaa11", { cwd: join(root, "proj-a") })?.id, jobA.id);
  assert.equal(resolveJobByIdOrPrefix("bbbb22", { cwd: join(root, "proj-a") }), undefined);
  assert.equal(listJobs({ includeAllProjects: true }).length, 2);

  // Concurrent O_EXCL notification claims allow exactly one winner.
  const claims = await Promise.all([
    claimJobNotification(dirA),
    claimJobNotification(dirA),
    claimJobNotification(dirA),
  ]);
  assert.equal(claims.filter(Boolean).length, 1);

  // Dead worker reconciliation marks stale dead PID as failed.
  const staleTime = new Date(Date.now() - 10_000).toISOString();
  await writeJsonAtomic(getJobJsonPath(dirA), {
    ...jobA,
    status: "running",
    phase: "awaiting_response",
    workerPid: 999_999,
    updatedAt: staleTime,
  } satisfies OracleJob);
  const reconciled = await reconcileDeadWorker(readJob(jobA.id)!);
  assert.equal(reconciled.status, "failed");
  assert.match(reconciled.error ?? "", /exited unexpectedly/i);

  // Active jobs cannot be cleaned; cancelled jobs can be cleaned.
  const refused = await cleanJobDir(jobB.id);
  assert.equal(refused.removed, false);
  await cancelJob(jobB.id);
  const cleaned = await cleanJobDir(jobB.id);
  assert.equal(cleaned.removed, true);
  assert.equal(readJob(jobB.id), undefined);

  // Retention pruning deletes old terminal jobs (outside post-notify grace).
  const oldCompleted = new Date(Date.now() - 40 * 86_400_000).toISOString();
  const { job: oldJob, jobDir: oldDir } = await createJobRecord({
    provider: "chatgpt",
    tier: "instant",
    cwd: join(root, "proj-a"),
    prompt: "Old run",
    config: DEFAULT_ORACLE_CONFIG,
  });
  await writeJsonAtomic(getJobJsonPath(oldDir), {
    ...oldJob,
    status: "complete",
    phase: "complete",
    completedAt: oldCompleted,
  } satisfies OracleJob);
  const pruned = await pruneExpiredJobs(DEFAULT_ORACLE_CONFIG);
  assert.equal(pruned, 1);
  assert.equal(readJob(oldJob.id), undefined);
});

test("JobWatcher runs zero timers when idle, delivers completions once, and recovers completions across restart", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-watcher-rt-"));
  const prevJobs = process.env.PI_ORACLE_JOBS_DIR;
  process.env.PI_ORACLE_JOBS_DIR = join(root, "jobs");
  t.after(async () => {
    if (prevJobs === undefined) delete process.env.PI_ORACLE_JOBS_DIR;
    else process.env.PI_ORACLE_JOBS_DIR = prevJobs;
    await rm(root, { recursive: true, force: true });
  });

  const delivered: string[] = [];
  const watcher = new JobWatcher({
    sessionId: "sess-restart",
    intervalMs: 100,
    onJobTerminal: (job) => {
      delivered.push(`${job.id}:${job.status}`);
    },
  });
  t.after(() => watcher.dispose());

  // Idle session starts zero timers.
  await watcher.syncSessionJobs();
  assert.equal(watcher.activeCount, 0);
  assert.equal(watcher.isTimerRunning, false);

  // Simulate a job that finished while Pi was restarted.
  const { job: finishedJob, jobDir: finishedDir } = await createJobRecord({
    provider: "chatgpt",
    tier: "instant",
    cwd: root,
    sessionId: "sess-restart",
    prompt: "Finished offline",
    config: DEFAULT_ORACLE_CONFIG,
  });
  await writeJsonAtomic(getJobJsonPath(finishedDir), {
    ...finishedJob,
    status: "complete",
    phase: "complete",
    completedAt: new Date().toISOString(),
  } satisfies OracleJob);

  await watcher.syncSessionJobs();
  assert.deepEqual(delivered, [`${finishedJob.id}:complete`]);
  assert.equal(watcher.isTimerRunning, false);

  // Calling syncSessionJobs again does not double-deliver.
  await watcher.syncSessionJobs();
  assert.deepEqual(delivered, [`${finishedJob.id}:complete`]);

  // Tracking an active job starts the timer and stops it automatically on completion.
  const { job: liveJob, jobDir: liveDir } = await createJobRecord({
    provider: "grok",
    mode: "fast",
    cwd: root,
    sessionId: "sess-restart",
    prompt: "Live run",
    config: DEFAULT_ORACLE_CONFIG,
  });
  watcher.track(liveJob.id);
  assert.equal(watcher.isTimerRunning, true);

  await writeJsonAtomic(getJobJsonPath(liveDir), {
    ...liveJob,
    status: "complete",
    phase: "complete",
    completedAt: new Date().toISOString(),
  } satisfies OracleJob);
  await watcher.checkOnce();
  assert.equal(delivered.length, 2);
  assert.equal(watcher.activeCount, 0);
  assert.equal(watcher.isTimerRunning, false);
});

test("worker executes in-process and as a detached native Node 24 TypeScript process", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-worker-rt-"));
  const prevJobs = process.env.PI_ORACLE_JOBS_DIR;
  const prevData = process.env.PI_ORACLE_DATA_DIR;
  process.env.PI_ORACLE_JOBS_DIR = join(root, "jobs");
  process.env.PI_ORACLE_DATA_DIR = join(root, "data");
  t.after(async () => {
    if (prevJobs === undefined) delete process.env.PI_ORACLE_JOBS_DIR;
    else process.env.PI_ORACLE_JOBS_DIR = prevJobs;
    if (prevData === undefined) delete process.env.PI_ORACLE_DATA_DIR;
    else process.env.PI_ORACLE_DATA_DIR = prevData;
    await rm(root, { recursive: true, force: true });
  });

  // Seed dummy state so worker auth check passes.
  await mkdir(join(root, "data", "state"), { recursive: true });
  await writeFile(getOracleStatePath("chatgpt"), JSON.stringify({ cookies: [] }));

  // 1. In-process worker run with injected driver verifies archive deletion + response write.
  const archivePath = join(root, "context.tar.zst");
  await writeFile(archivePath, "dummy-archive");
  const { job: job1, jobDir: dir1 } = await createJobRecord({
    provider: "chatgpt",
    tier: "instant",
    cwd: root,
    prompt: "Explain this code",
    archivePath,
    config: DEFAULT_ORACLE_CONFIG,
  });

  const completed = await runWorkerJob(dir1, {
    driver: {
      async run(ctx) {
        await ctx.onPhase("uploading");
        await ctx.onArchiveUploaded();
        await ctx.onConversation({
          chatUrl: "https://chatgpt.com/c/abc-123",
          conversationId: "abc-123",
        });
        return {
          responseText: "Clean greenfield answer.",
          chatUrl: "https://chatgpt.com/c/abc-123",
          conversationId: "abc-123",
          artifacts: [],
        };
      },
    },
  });

  assert.equal(completed.status, "complete");
  assert.equal(completed.conversationId, "abc-123");
  assert.equal(completed.archiveDeletedAfterUpload, true);
  assert.equal(existsSync(archivePath), false);
  assert.equal((await readFile(completed.responsePath, "utf8")).trim(), "Clean greenfield answer.");

  // 2. Detached native Node 24 .ts worker process with a mock driver module.
  const mockDriverPath = join(root, "mock-driver.ts");
  await writeFile(
    mockDriverPath,
    `export async function run(ctx: any) {
      await ctx.onPhase("awaiting_response");
      return { responseText: "Detached TS worker OK: " + ctx.prompt, chatUrl: "https://chatgpt.com/c/detached-1", conversationId: "detached-1", artifacts: [] };
    }\n`,
  );

  const { job: job2, jobDir: dir2 } = await createJobRecord({
    provider: "chatgpt",
    tier: "instant",
    cwd: root,
    prompt: "hello-detached",
    config: DEFAULT_ORACLE_CONFIG,
  });

  const pid = spawnDetachedWorker(resolve(WORKER_SCRIPT), dir2, {
    env: {
      PI_ORACLE_JOBS_DIR: join(root, "jobs"),
      PI_ORACLE_DATA_DIR: join(root, "data"),
      PI_ORACLE_DRIVER_MODULE: mockDriverPath,
    },
  });
  assert.ok(pid > 0);

  let finalJob: OracleJob | undefined;
  for (let i = 0; i < 60; i += 1) {
    finalJob = readJob(job2.id);
    if (finalJob && (finalJob.status === "complete" || finalJob.status === "failed")) break;
    await sleep(100);
  }
  assert.equal(finalJob?.status, "complete");
  assert.equal((await readFile(job2.responsePath, "utf8")).trim(), "Detached TS worker OK: hello-detached");
});

import assert from "node:assert/strict";
import childProcess, { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate, setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  authenticateProvider,
  getAuthLockPath,
  hasProviderAuthState,
  isTransientNavigationError,
  readProviderAuthMeta,
} from "../extensions/oracle/auth.ts";
import { BrowserSession, resetAgentBrowserCommandCache, runAgentBrowser, scrubBrowserSubprocessEnv } from "../extensions/oracle/browser.ts";
import { DEFAULT_ORACLE_CONFIG, getOracleStateMetaPath, getOracleStatePath } from "../extensions/oracle/config.ts";
import {
  JobWatcher,
  acquireExclusiveProcessLock,
  cancelJob,
  claimJobNotification,
  cleanJobDir,
  createJobRecord,
  getCancelMarkerPath,
  getJobJsonPath,
  getProcessIdentity,
  getWorkerLockPath,
  isJobWorkerAlive,
  isTrackedProcessAlive,
  listJobs,
  normalizeConversationKey,
  pruneExpiredJobs,
  readJob,
  reconcileDeadWorker,
  releaseExclusiveProcessLock,
  resolveJobByIdOrPrefix,
  spawnDetachedWorker,
  writeJsonAtomic,
  type OracleJob,
} from "../extensions/oracle/jobs.ts";
import { runWorkerJob, type RunWorkerOptions } from "../extensions/oracle/worker.ts";
import type { ProviderDriver } from "../extensions/oracle/providers/types.ts";

const WORKER_SCRIPT = fileURLToPath(new URL("../extensions/oracle/worker.ts", import.meta.url));

async function getProcessStartToken(pid: number): Promise<string> {
  const identity = await getProcessIdentity(pid);
  assert.equal(identity.status, "verified");
  return identity.token;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function mockStartTokenQuery(
  t: TestContext,
  platform: "darwin" | "win32",
  lookup: (options: { timeout: number; signal?: AbortSignal }) => Promise<string>,
) {
  t.mock.property(process, "platform", platform);
  const query = t.mock.fn(async (_file: string, _args: string[], options: { timeout: number; signal?: AbortSignal }) => ({
    stdout: await lookup(options),
    stderr: "",
  }));
  t.mock.property(childProcess as { execFile: unknown }, "execFile", Object.assign(
    () => { throw new Error("Expected promisified execFile"); },
    { [promisify.custom]: query },
  ));
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return query;
}

function setTestEnv(t: TestContext, name: string, value: string) {
  const previous = process.env[name];
  process.env[name] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  });
}

test("process start tokens are identical across time zones", async (t) => {
  setTestEnv(t, "TZ", "UTC");
  const utc = await getProcessStartToken(process.pid);
  assert.ok(utc);
  process.env.TZ = "America/Los_Angeles";
  assert.equal(await getProcessStartToken(process.pid), utc);

  if (process.platform !== "linux" && process.platform !== "win32") {
    assert.match(utc, /^ps-utc:/);
    const { stdout } = await promisify(childProcess.execFile)("ps", ["-p", String(process.pid), "-o", "lstart="], {
      encoding: "utf8",
    });
    const legacy = `ps:${stdout.trim().replace(/\s+/g, " ")}`;
    assert.equal(await isTrackedProcessAlive(process.pid, legacy), true);

    process.env.TZ = "UTC";
    assert.equal(await isTrackedProcessAlive(process.pid, utc), true);
    assert.equal(await isTrackedProcessAlive(process.pid, legacy), false, "ambiguous legacy token must not authorize signaling");
    const root = await mkdtemp(join(tmpdir(), "oracle-legacy-token-"));
    setTestEnv(t, "PI_ORACLE_JOBS_DIR", join(root, "jobs"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const { job, jobDir } = await createJobRecord({
      provider: "chatgpt", cwd: root, prompt: "legacy tracking", config: DEFAULT_ORACLE_CONFIG,
    });
    const running: OracleJob = { ...job, status: "running", workerPid: process.pid, workerStartToken: legacy };
    await writeJsonAtomic(getJobJsonPath(jobDir), running);
    assert.equal((await reconcileDeadWorker(running)).status, "running");
  }
});

test("auth helpers read saved state/meta, enforce exclusive auth lock, and classify transient errors", async (t) => {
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

  // Concurrent authenticateProvider must refuse when another live process holds the provider auth lock.
  const lock = await acquireExclusiveProcessLock(getAuthLockPath("chatgpt"));
  assert.ok(lock);
  try {
    await assert.rejects(
      () => authenticateProvider("chatgpt", DEFAULT_ORACLE_CONFIG),
      /already in progress/i,
    );
  } finally {
    await releaseExclusiveProcessLock(getAuthLockPath("chatgpt"), lock.nonce);
  }

  assert.equal(isTransientNavigationError(new Error("Execution context was destroyed")), true);
  assert.equal(isTransientNavigationError(new Error("Inspected target navigated or closed")), true);
  assert.equal(isTransientNavigationError(new Error("Browser closed by user")), false);
});

test("jobs verify process start token (PID reuse safety), handle missing-PID reconciliation, and clean external archives", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-jobs-rt-"));
  const prevJobs = process.env.PI_ORACLE_JOBS_DIR;
  process.env.PI_ORACLE_JOBS_DIR = join(root, "jobs");
  t.after(async () => {
    if (prevJobs === undefined) delete process.env.PI_ORACLE_JOBS_DIR;
    else process.env.PI_ORACLE_JOBS_DIR = prevJobs;
    await rm(root, { recursive: true, force: true });
  });

  // Real current process token matches; wrong token is rejected as recycled PID.
  const selfToken = await getProcessStartToken(process.pid);
  assert.ok(selfToken);
  assert.equal(await isTrackedProcessAlive(process.pid, selfToken), true);
  assert.equal(await isTrackedProcessAlive(process.pid, "stale-wrong-token"), false);
  assert.equal(await isTrackedProcessAlive(process.pid, undefined), false);

  // Conversation key normalization derives IDs from chatUrl when conversationId is absent.
  assert.equal(normalizeConversationKey("https://chatgpt.com/c/abc-999?ref=1"), "abc-999");
  assert.equal(normalizeConversationKey("https://grok.com/c/xyz-123?rid=foo"), "xyz-123");
  assert.equal(normalizeConversationKey("https://grok.com/chat/grok-456"), "grok-456");
  assert.equal(normalizeConversationKey("https://grok.com/chat/grok-456", "grok-456"), "grok-456");
  assert.equal(normalizeConversationKey("https://grok.com/chat/grok-456/"), "grok-456");
  assert.equal(normalizeConversationKey(undefined, "bare-id-1"), "bare-id-1");

  const externalArchive = join(root, "retained-context.tar.zst");
  await writeFile(externalArchive, "context-bytes");

  const { job: jobA, jobDir: dirA } = await createJobRecord({
    id: "aaaa1111-0000-4000-8000-000000000001",
    provider: "chatgpt",
    tier: "pro",
    cwd: join(root, "proj-a"),
    sessionId: "sess-1",
    prompt: "Review architecture",
    archivePath: externalArchive,
    config: DEFAULT_ORACLE_CONFIG,
  });

  const { job: jobB, jobDir: dirB } = await createJobRecord({
    id: "bbbb2222-0000-4000-8000-000000000002",
    provider: "grok",
    mode: "expert",
    cwd: join(root, "proj-b"),
    sessionId: "sess-2",
    prompt: "Check edge cases",
    config: DEFAULT_ORACLE_CONFIG,
  });

  assert.partialDeepStrictEqual(resolveJobByIdOrPrefix("aaaa11", { cwd: join(root, "proj-a") }), {
    job: { id: jobA.id },
  });
  assert.partialDeepStrictEqual(resolveJobByIdOrPrefix("bbbb22", { cwd: join(root, "proj-a") }), {
    error: { code: "job_not_found" },
  });
  assert.equal(listJobs({ includeAllProjects: true }).length, 2);

  // Concurrent O_EXCL notification claims allow exactly one winner.
  const claims = await Promise.all([
    claimJobNotification(dirA),
    claimJobNotification(dirA),
    claimJobNotification(dirA),
  ]);
  assert.equal(claims.filter(Boolean).length, 1);

  // Reused PID (pointing to our own live PID with mismatched start token) must NOT be signaled and reconciles as dead.
  await writeJsonAtomic(getJobJsonPath(dirA), {
    ...jobA,
    status: "running",
    phase: "awaiting_response",
    workerPid: process.pid,
    workerStartToken: "wrong-boot-token",
  } satisfies OracleJob);
  const reconciled = await reconcileDeadWorker(readJob(jobA.id)!);
  assert.equal(reconciled.status, "failed");
  assert.match(reconciled.error ?? "", /exited unexpectedly/i);

  // Cleaning the terminal job also removes its un-uploaded external archive.
  const cleanedA = await cleanJobDir(jobA.id);
  assert.equal(cleanedA.removed, true);
  assert.equal(existsSync(externalArchive), false);

  // Missing-PID queued job reconciles cleanly as failed instead of sticking forever.
  assert.equal((await reconcileDeadWorker(readJob(jobB.id)!)).status, "queued", "a new record is still starting");
  const oldCreation = new Date(Date.now() - 60 * 60_000).toISOString();
  await writeJsonAtomic(getJobJsonPath(dirB), {
    ...jobB,
    createdAt: oldCreation,
    updatedAt: oldCreation,
  });
  const reconciledNoPid = await reconcileDeadWorker(readJob(jobB.id)!);
  assert.equal(reconciledNoPid.status, "failed");
  assert.match(reconciledNoPid.error ?? "", /never started/i);

  // Live worker cannot be cleaned; cancelling a job without a live worker persists cancelled cleanly.
  const { job: jobLive, jobDir: dirLive } = await createJobRecord({
    provider: "chatgpt",
    tier: "instant",
    cwd: join(root, "proj-a"),
    prompt: "Live job",
    config: DEFAULT_ORACLE_CONFIG,
  });
  await writeJsonAtomic(getJobJsonPath(dirLive), {
    ...jobLive,
    status: "running",
    workerPid: process.pid,
    workerStartToken: selfToken,
  } satisfies OracleJob);
  const refused = await cleanJobDir(jobLive.id);
  assert.equal(refused.removed, false);

  // Stale lock reclaim under concurrency allows exactly one winner.
  const staleLockPath = join(root, "stale-race.lock");
  await writeFile(
    staleLockPath,
    JSON.stringify({ pid: process.pid, startToken: "dead-old-token", nonce: "stale-1", acquiredAt: new Date().toISOString() }),
  );
  const lockWinners = await Promise.all(
    Array.from({ length: 5 }, () => acquireExclusiveProcessLock(staleLockPath)),
  );
  const acquired = lockWinners.filter((entry): entry is NonNullable<typeof entry> => Boolean(entry));
  assert.equal(acquired.length, 1, "concurrent stale-lock reclaim must grant lock to exactly one winner");
  await releaseExclusiveProcessLock(staleLockPath, acquired[0]!.nonce);

  // Retention pruning removes expired terminal jobs even when their owning session was never reopened.
  const oldCompleted = new Date(Date.now() - 40 * 86_400_000).toISOString();
  const { job: oldJob, jobDir: oldDir } = await createJobRecord({
    provider: "chatgpt",
    tier: "instant",
    cwd: join(root, "proj-a"),
    sessionId: "sess-prune",
    prompt: "Old run",
    config: DEFAULT_ORACLE_CONFIG,
  });
  await writeJsonAtomic(getJobJsonPath(oldDir), {
    ...oldJob,
    status: "complete",
    phase: "complete",
    completedAt: oldCompleted,
  } satisfies OracleJob);
  assert.equal(await pruneExpiredJobs(DEFAULT_ORACLE_CONFIG), 1);
  assert.equal(readJob(oldJob.id), undefined);
});

test("JobWatcher uses event-driven fs.watch with zero idle watchers, handles errors safely, and recovers across restart", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-watcher-rt-"));
  const prevJobs = process.env.PI_ORACLE_JOBS_DIR;
  process.env.PI_ORACLE_JOBS_DIR = join(root, "jobs");
  t.after(async () => {
    if (prevJobs === undefined) delete process.env.PI_ORACLE_JOBS_DIR;
    else process.env.PI_ORACLE_JOBS_DIR = prevJobs;
    await rm(root, { recursive: true, force: true });
  });

  const delivered: string[] = [];
  const errors: unknown[] = [];
  let failOnce = false;
  const watcher = new JobWatcher({
    sessionId: "sess-restart",
    livenessIntervalMs: 50,
    onJobTerminal: async (job) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("transient delivery failure");
      }
      delivered.push(`${job.id}:${job.status}`);
    },
    onError: (err) => errors.push(err),
  });
  t.after(() => watcher.dispose());

  // Idle session holds zero watchers.
  await watcher.syncSessionJobs();
  assert.equal(watcher.activeCount, 0);
  assert.equal(watcher.isWatching, false);

  // Job completed while Pi was offline is delivered once on startup; failed delivery releases claim for retry.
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

  failOnce = true;
  await watcher.syncSessionJobs();
  assert.equal(errors.length, 1);
  assert.equal(delivered.length, 0);

  // Retry succeeds because the failed delivery released the notification claim.
  await watcher.syncSessionJobs();
  assert.deepEqual(delivered, [`${finishedJob.id}:complete`]);
  assert.equal(watcher.isWatching, false);

  // Tracking a running job wakes via fs.watch when job.json transitions to complete and stops watching immediately.
  const selfToken = await getProcessStartToken(process.pid);
  const { job: liveJob, jobDir: liveDir } = await createJobRecord({
    provider: "grok",
    mode: "fast",
    cwd: root,
    sessionId: "sess-restart",
    prompt: "Live run",
    config: DEFAULT_ORACLE_CONFIG,
  });
  await writeJsonAtomic(getJobJsonPath(liveDir), {
    ...liveJob,
    status: "running",
    workerPid: process.pid,
    workerStartToken: selfToken,
  } satisfies OracleJob);

  watcher.track(liveJob.id);
  assert.equal(watcher.isWatching, true);
  await sleep(50);

  failOnce = true;
  await writeJsonAtomic(getJobJsonPath(liveDir), {
    ...liveJob,
    status: "complete",
    phase: "complete",
    completedAt: new Date().toISOString(),
  } satisfies OracleJob);

  for (let i = 0; i < 40; i += 1) {
    if (delivered.length >= 2 && !watcher.isWatching) break;
    await sleep(50);
  }
  assert.equal(delivered.length, 2);
  assert.equal(errors.length, 2);
  assert.equal(watcher.activeCount, 0);
  assert.equal(watcher.isWatching, false);

  // Liveness sweep reconciles a running job whose worker is SIGKILLed without touching jobDir.
  const sigkillEvents: OracleJob[] = [];
  const killWatcher = new JobWatcher({
    sessionId: "sess-sigkill",
    livenessIntervalMs: 40,
    onJobTerminal: (j) => {
      sigkillEvents.push(j);
    },
  });
  t.after(() => killWatcher.dispose());

  const dummyWorker = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  assert.ok(dummyWorker.pid);
  t.after(() => {
    try {
      if (dummyWorker.exitCode === null) process.kill(dummyWorker.pid!, "SIGKILL");
    } catch {
      // Already dead.
    }
  });
  const dummyToken = await getProcessStartToken(dummyWorker.pid);
  const { job: killedJob, jobDir: killedDir } = await createJobRecord({
    provider: "chatgpt",
    tier: "instant",
    cwd: root,
    sessionId: "sess-sigkill",
    prompt: "Silent SIGKILL death",
    config: DEFAULT_ORACLE_CONFIG,
  });
  await writeJsonAtomic(getJobJsonPath(killedDir), {
    ...killedJob,
    status: "running",
    phase: "awaiting_response",
    workerPid: dummyWorker.pid,
    workerStartToken: dummyToken,
  } satisfies OracleJob);

  killWatcher.track(killedJob.id);
  assert.equal(killWatcher.isWatching, true);
  // Kill the worker silently with SIGKILL without modifying any file in killedDir.
  process.kill(dummyWorker.pid, "SIGKILL");
  await new Promise<void>((resolveExit) => dummyWorker.once("exit", () => resolveExit()));

  for (let i = 0; i < 40 && sigkillEvents.length === 0; i += 1) {
    await sleep(25);
  }
  assert.equal(sigkillEvents.length, 1);
  assert.equal(sigkillEvents[0]!.status, "failed");
  assert.equal(killWatcher.isWatching, false);

  // Browser subprocess env scrubbing strips Chromium safe-storage password overrides while keeping other vars.
  const scrubbed = scrubBrowserSubprocessEnv({
    PATH: "/usr/bin",
    PI_ORACLE_DATA_DIR: "/tmp/oracle",
    SWEET_COOKIE_CHROME_SAFE_STORAGE_PASSWORD: "secret-chrome",
    SWEET_COOKIE_BRAVE_SAFE_STORAGE_PASSWORD: "secret-brave",
    SWEET_COOKIE_EDGE_SAFE_STORAGE_PASSWORD: "secret-edge",
  });
  assert.equal(scrubbed.PATH, "/usr/bin");
  assert.equal(scrubbed.PI_ORACLE_DATA_DIR, "/tmp/oracle");
  assert.equal(scrubbed.SWEET_COOKIE_CHROME_SAFE_STORAGE_PASSWORD, undefined);
  assert.equal(scrubbed.SWEET_COOKIE_BRAVE_SAFE_STORAGE_PASSWORD, undefined);
  assert.equal(scrubbed.SWEET_COOKIE_EDGE_SAFE_STORAGE_PASSWORD, undefined);
});

test("JobWatcher catches atomic completion during the initial non-terminal state check", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-watcher-arm-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { job, jobDir } = await createJobRecord({
    provider: "chatgpt", cwd: root, prompt: "watch arming", config: DEFAULT_ORACLE_CONFIG, agentDir: root,
  });
  const delivered = deferred<OracleJob>();
  const watcher = new JobWatcher({ agentDir: root, onJobTerminal: delivered.resolve });
  t.after(() => watcher.dispose());
  const initialRead = deferred<void>();
  const completionWritten = deferred<void>();
  const checkJob = watcher.checkJob.bind(watcher);
  t.mock.method(watcher, "checkJob", async (id: string) => {
    const terminal = await checkJob(id);
    initialRead.resolve();
    await completionWritten.promise;
    return terminal;
  }, { times: 1 });

  watcher.track(job.id);
  await initialRead.promise;
  await writeJsonAtomic(getJobJsonPath(jobDir), { ...job, status: "complete", phase: "complete" });
  completionWritten.resolve();
  await Promise.race([
    delivered.promise.then((current) => assert.equal(current.id, job.id)),
    sleep(1_000, undefined, { ref: false }).then(() => assert.fail("completion missed by native watcher")),
  ]);
  await setImmediate();
  assert.equal(watcher.activeCount, 0);
});

test("JobWatcher keeps polling after EMFILE and delivers later completion", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-watcher-emfile-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { job, jobDir } = await createJobRecord({
    provider: "chatgpt", cwd: root, prompt: "watch fallback", config: DEFAULT_ORACLE_CONFIG, agentDir: root,
  });
  const failure = Object.assign(new Error("too many open files"), { code: "EMFILE" });
  t.mock.method(fs, "watch", async function* () { throw failure; });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const failed = deferred<unknown>();
  const delivered = deferred<OracleJob>();
  const watcher = new JobWatcher({
    agentDir: root, livenessIntervalMs: 20, onError: failed.resolve, onJobTerminal: delivered.resolve,
  });
  t.after(() => watcher.dispose());

  watcher.track(job.id);
  assert.equal(await failed.promise, failure);
  assert.equal(watcher.activeCount, 1);
  await writeJsonAtomic(getJobJsonPath(jobDir), { ...job, status: "complete", phase: "complete" });
  await Promise.race([
    delivered.promise.then((current) => assert.equal(current.id, job.id)),
    sleep(1_000).then(() => assert.fail("completion missed by fallback sweep")),
  ]);
  await setImmediate();
  assert.equal(watcher.activeCount, 0);
});

test("JobWatcher isolates per-job read errors in the fallback sweep so other jobs still deliver", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-watcher-sweep-isolate-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { job: blockedJob, jobDir: blockedDir } = await createJobRecord({
    provider: "chatgpt", cwd: root, prompt: "unreadable job", config: DEFAULT_ORACLE_CONFIG, agentDir: root,
  });
  const { job: healthyJob, jobDir: healthyDir } = await createJobRecord({
    provider: "chatgpt", cwd: root, prompt: "healthy job", config: DEFAULT_ORACLE_CONFIG, agentDir: root,
  });
  const eacces = Object.assign(new Error("permission denied"), { code: "EACCES" });
  const originalLstat = fs.lstat;
  t.mock.method(fs, "watch", async function* () {
    throw Object.assign(new Error("too many open files"), { code: "EMFILE" });
  });
  t.mock.method(fs, "lstat", async (target: Parameters<typeof fs.lstat>[0], ...rest: unknown[]) => {
    if (String(target) === getJobJsonPath(blockedDir)) throw eacces;
    return Reflect.apply(originalLstat, fs, [target, ...rest]);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  await writeFile(getJobJsonPath(blockedDir), "{", "utf8");
  const errors: unknown[] = [];
  const delivered = deferred<OracleJob>();
  const watcher = new JobWatcher({
    agentDir: root,
    livenessIntervalMs: 20,
    onError: (err) => errors.push(err),
    onJobTerminal: delivered.resolve,
  });
  t.after(() => watcher.dispose());

  watcher.track(blockedJob.id);
  watcher.track(healthyJob.id);
  await writeJsonAtomic(getJobJsonPath(healthyDir), { ...healthyJob, status: "complete", phase: "complete" });
  await Promise.race([
    delivered.promise.then((current) => assert.equal(current.id, healthyJob.id)),
    sleep(1_000).then(() => assert.fail("healthy job completion blocked by unreadable sibling job")),
  ]);
  assert.ok(errors.includes(eacces), "per-job EACCES error was reported to onError");
  assert.equal(watcher.activeCount, 1, "unreadable job stays tracked while healthy job was delivered");
});

test("a live POSIX lock stays exclusive when its identity is unavailable", async (t) => {
  let available = true;
  mockStartTokenQuery(t, "darwin", async () => {
    if (!available) throw Object.assign(new Error("ps unavailable"), { code: "ENOENT" });
    return "Thu Dec 10 20:00:00 2026\n";
  });

  const root = await mkdtemp(join(tmpdir(), "oracle-live-posix-lock-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const lockPath = join(root, "worker.lock");
  const acquired = await acquireExclusiveProcessLock(lockPath);
  assert.ok(acquired);
  assert.equal(acquired.startToken, "ps-utc:Thu Dec 10 20:00:00 2026");
  available = false;
  assert.deepEqual(await getProcessIdentity(process.pid), { status: "unavailable" });
  assert.equal(await isTrackedProcessAlive(process.pid, acquired.startToken), false);
  assert.equal(await acquireExclusiveProcessLock(lockPath), undefined);
  assert.deepEqual(JSON.parse(await readFile(lockPath, "utf8")), acquired);
  const newLock = join(root, "new.lock");
  await assert.rejects(acquireExclusiveProcessLock(newLock), /lock owner process identity/);
  assert.equal(existsSync(newLock), false);

  available = true;
  const malformed = { ...acquired, startToken: 12345 };
  await writeFile(lockPath, JSON.stringify(malformed));
  assert.equal(await acquireExclusiveProcessLock(lockPath), undefined);
  assert.deepEqual(JSON.parse(await readFile(lockPath, "utf8")), malformed);
});

test("Windows keeps jobs and locks for live PIDs whose creation time is unavailable", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-win-identity-"));
  const previousJobs = process.env.PI_ORACLE_JOBS_DIR;
  process.env.PI_ORACLE_JOBS_DIR = join(root, "jobs");
  t.after(async () => {
    if (previousJobs === undefined) delete process.env.PI_ORACLE_JOBS_DIR;
    else process.env.PI_ORACLE_JOBS_DIR = previousJobs;
    await rm(root, { recursive: true, force: true });
  });
  let creationTime: string | undefined = "639000000000000001";
  const query = mockStartTokenQuery(t, "win32", async () => {
    await setImmediate();
    if (creationTime === undefined) throw new Error("creation-time query failed");
    return `${creationTime}\r\n`;
  });

  const pendingToken = getProcessStartToken(process.pid);
  assert.ok(pendingToken instanceof Promise);
  const startToken = await pendingToken;
  assert.equal(startToken, "win32:639000000000000001");
  const [file, , options] = query.mock.calls[0]!.arguments;
  assert.match(file, /\\powershell\.exe$/i);
  assert.equal(options.timeout, 3_000);
  const pendingLiveness = isTrackedProcessAlive(process.pid, startToken);
  assert.ok(pendingLiveness instanceof Promise);
  assert.equal(await pendingLiveness, true);
  assert.equal(await isTrackedProcessAlive(process.pid, "win32:639000000000000000"), false);
  creationTime = undefined;

  const { job, jobDir } = await createJobRecord({
    provider: "chatgpt", cwd: root, prompt: "live Windows worker", config: DEFAULT_ORACLE_CONFIG,
  });
  const lockPath = getWorkerLockPath(jobDir);
  for (const token of [startToken, undefined]) {
    const running: OracleJob = { ...job, status: "running", workerPid: process.pid, workerStartToken: token };
    await writeJsonAtomic(getJobJsonPath(jobDir), running);
    assert.equal(await isJobWorkerAlive(running), true);
    assert.equal(await isTrackedProcessAlive(process.pid, token), false);
    assert.equal((await reconcileDeadWorker(running)).status, "running");
    await assert.rejects(cancelJob(job.id), /process identity could not be verified/);
    assert.equal(readJob(job.id)?.status, "running");

    await writeFile(lockPath, JSON.stringify({ pid: process.pid, startToken: token, nonce: "live-owner" }));
    assert.equal(await acquireExclusiveProcessLock(lockPath), undefined);
    assert.equal(JSON.parse(await readFile(lockPath, "utf8")).nonce, "live-owner");
    const withLockOnly = { ...running, workerPid: undefined, workerStartToken: undefined };
    await writeJsonAtomic(getJobJsonPath(jobDir), withLockOnly);
    assert.equal((await reconcileDeadWorker(withLockOnly)).status, "running");
  }
});

for (const { platform, recover, queries } of [
  { platform: "win32", recover: true, queries: 2 },
  { platform: "win32", recover: false, queries: 3 },
  { platform: "darwin", recover: false, queries: 1 },
] as const) {
  test(recover
    ? "Windows worker launch retries identity and publishes it before starting the child"
    : `${platform} worker launch kills the waiting child without publishing an unverified PID`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "oracle-worker-launch-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const { job, jobDir } = await createJobRecord({
      provider: "chatgpt", cwd: root, prompt: "Worker launch", config: DEFAULT_ORACLE_CONFIG, agentDir: root,
    });
    const worker = join(root, "worker.mjs");
    const started = join(jobDir, "started");
    await writeFile(worker, `
      import { readFileSync, writeFileSync } from "node:fs";
      import { join } from "node:path";
      process.once("message", (message) => {
        if (message === "start") {
          writeFileSync(join(process.argv[2], "started"), readFileSync(join(process.argv[2], "job.json")));
        }
        process.exit();
      });
      process.once("disconnect", () => process.exit(2));
    `);

    const pidsDuringLookup: (number | undefined)[] = [];
    const ticks = "639000000000000001";
    mockStartTokenQuery(t, platform, async () => {
      pidsDuringLookup.push(readJob(job.id, root)?.workerPid);
      if (pidsDuringLookup.length === 1 || !recover) throw new Error("creation-time query failed");
      return `${ticks}\r\n`;
    });
    const spawnReal = spawn;
    let child: ReturnType<typeof spawn> | undefined;
    let exited: Promise<unknown[]> | undefined;
    t.mock.method(childProcess, "spawn", (...args: Parameters<typeof spawn>) => {
      child = spawnReal(...args);
      exited = once(child, "exit");
      return child;
    });
    syncBuiltinESMExports();
    t.after(() => { child?.kill(); });

    const launching = spawnDetachedWorker(worker, jobDir, { agentDir: root });
    if (recover) {
      const launched = await launching;
      child?.ref();
      assert.equal(launched.startToken, `win32:${ticks}`);
      assert.deepEqual(await exited, [0, null]);
      const published = JSON.parse(await readFile(started, "utf8")) as OracleJob;
      assert.equal(published.workerPid, launched.pid);
      assert.equal(published.workerStartToken, launched.startToken);
    } else {
      await assert.rejects(launching, /Could not establish Oracle worker process identity/);
      child?.ref();
      assert.deepEqual(await exited, [null, "SIGTERM"]);
      assert.equal(existsSync(started), false);
      assert.deepEqual(readJob(job.id, root), JSON.parse(JSON.stringify(job)));
    }
    assert.deepEqual(pidsDuringLookup, Array(queries).fill(undefined));
    assert.equal(child?.connected, false);
  });
}

test("Windows worker launch aborts without releasing the waiting child when submission signal fires", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-win-abort-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { job, jobDir } = await createJobRecord({
    provider: "chatgpt", cwd: root, prompt: "Windows abort", config: DEFAULT_ORACLE_CONFIG, agentDir: root,
  });
  const worker = join(root, "worker.mjs");
  const started = join(jobDir, "started");
  await writeFile(worker, `
    import { writeFileSync } from "node:fs";
    import { join } from "node:path";
    process.once("message", (message) => {
      if (message === "start") writeFileSync(join(process.argv[2], "started"), "started");
      process.exit();
    });
    process.once("disconnect", () => process.exit(2));
  `);

  const controller = new AbortController();
  let resolveLookup!: (value: string) => void;
  const lookupStarted = new Promise<void>((resolve) => {
    mockStartTokenQuery(t, "win32", async ({ signal }) => {
      assert.equal(signal, controller.signal);
      resolve();
      return await new Promise<string>((done) => { resolveLookup = done; });
    });
  });

  const spawnReal = spawn;
  let child: ReturnType<typeof spawn> | undefined;
  let exited: Promise<unknown[]> | undefined;
  t.mock.method(childProcess, "spawn", (...args: Parameters<typeof spawn>) => {
    child = spawnReal(...args);
    exited = once(child, "exit");
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { child?.kill(); });

  const launching = spawnDetachedWorker(worker, jobDir, { agentDir: root, signal: controller.signal });
  await lookupStarted;
  controller.abort();
  resolveLookup("639000000000000001\r\n");

  await assert.rejects(launching, (error: unknown) => error instanceof Error && error.name === "AbortError");
  child?.ref();
  assert.deepEqual(await exited, [null, "SIGTERM"]);
  assert.equal(existsSync(started), false);
  assert.deepEqual(readJob(job.id, root), JSON.parse(JSON.stringify(job)));
  assert.equal(child?.connected, false);
});

test("a running worker aborts and releases its browser and lock after the cancel marker is written", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-cancel-marker-"));
  setTestEnv(t, "PI_ORACLE_JOBS_DIR", join(root, "jobs"));
  setTestEnv(t, "PI_ORACLE_DATA_DIR", join(root, "data"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const close = t.mock.method(BrowserSession.prototype, "close", async () => {});
  const { job, jobDir } = await createJobRecord({
    provider: "chatgpt", cwd: root, prompt: "cancel by marker", config: DEFAULT_ORACLE_CONFIG,
  });
  let observedAbort = false;
  const worker = await runWorkerJob(jobDir, {
    skipAuthStateCheck: true,
    driver: {
      async run({ signal }) {
        assert.equal(readJob(job.id)?.status, "running");
        assert.equal(signal.aborted, false);
        await writeFile(getCancelMarkerPath(jobDir), "");
        // Keep the test bounded even if the worker never notices the marker.
        await sleep(2_000, undefined, { signal }).catch((error: unknown) => {
          if (!signal.aborted) throw error;
        });
        observedAbort = signal.aborted;
        return { responseText: "cancelled response must not be written", artifacts: [] };
      },
    },
  });
  assert.equal(observedAbort, true);
  assert.equal(worker.status, "cancelled");
  assert.equal(readJob(job.id)?.status, "cancelled");
  assert.equal(existsSync(job.responsePath), false);
  assert.equal(close.mock.callCount(), 1);
  assert.equal(existsSync(getWorkerLockPath(jobDir)), false);
});

test("a running worker still aborts on the cancel marker when directory watching fails", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-cancel-watch-fail-"));
  setTestEnv(t, "PI_ORACLE_JOBS_DIR", join(root, "jobs"));
  setTestEnv(t, "PI_ORACLE_DATA_DIR", join(root, "data"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const close = t.mock.method(BrowserSession.prototype, "close", async () => {});
  const { job, jobDir } = await createJobRecord({
    provider: "chatgpt", cwd: root, prompt: "cancel when watch fails", config: DEFAULT_ORACLE_CONFIG,
  });
  let observedAbort = false;
  const worker = await runWorkerJob(jobDir, {
    skipAuthStateCheck: true,
    watchDirectory: (() => ({
      async *[Symbol.asyncIterator]() {
        throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
      },
    })) as unknown as RunWorkerOptions["watchDirectory"],
    driver: {
      async run({ signal }) {
        assert.equal(signal.aborted, false);
        await sleep(25);
        await writeFile(getCancelMarkerPath(jobDir), "");
        await sleep(2_000, undefined, { signal }).catch((error: unknown) => {
          if (!signal.aborted) throw error;
        });
        observedAbort = signal.aborted;
        return { responseText: "cancelled response must not be written", artifacts: [] };
      },
    },
  });
  assert.equal(observedAbort, true);
  assert.equal(worker.status, "cancelled");
  assert.equal(readJob(job.id)?.status, "cancelled");
  assert.equal(existsSync(job.responsePath), false);
  assert.equal(close.mock.callCount(), 1);
  assert.equal(existsSync(getWorkerLockPath(jobDir)), false);
});

test("Windows cancelJob gives the worker time to exit and only escalates after rechecking identity", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-win-cancel-poll-"));
  setTestEnv(t, "PI_ORACLE_JOBS_DIR", join(root, "jobs"));
  t.after(() => rm(root, { recursive: true, force: true }));

  for (const scenario of ["graceful exit", "force kill", "reused PID"] as const) {
    await t.test(scenario, async (t) => {
      const fixturePid = 987_654;
      const ticks = "639000000000000002";
      const events: string[] = [];
      const query = mockStartTokenQuery(t, "win32", async () => {
        if (scenario === "reused PID" && events.includes("identity")) return "639000000000000003\n";
        events.push("identity");
        return `${ticks}\r\n`;
      });
      const { job, jobDir } = await createJobRecord({
        provider: "chatgpt", cwd: root, prompt: "cancel poll", config: DEFAULT_ORACLE_CONFIG,
      });
      await writeJsonAtomic(getJobJsonPath(jobDir), {
        ...job,
        status: "running",
        workerPid: fixturePid,
        workerStartToken: `win32:${ticks}`,
      } satisfies OracleJob);

      let now = Date.now();
      let probes = 0;
      t.mock.method(Date, "now", () => now);
      const realKill = process.kill.bind(process);
      t.mock.method(process, "kill", (pid: number, signal?: string | number) => {
        if (pid !== fixturePid) return realKill(pid, signal);
        if (signal !== 0) {
          events.push(String(signal));
          return true;
        }
        if (events.includes("identity") && ++probes === 3) {
          assert.equal(existsSync(getCancelMarkerPath(jobDir)), true);
          events.push("grace period");
          if (scenario !== "graceful exit") now += 5_000;
        }
        if ((scenario === "graceful exit" && probes >= 3) || events.includes("SIGKILL")) {
          throw Object.assign(new Error("No such process"), { code: "ESRCH" });
        }
        return true;
      });

      assert.equal((await cancelJob(job.id)).status, "cancelled");
      assert.deepEqual(events, scenario === "force kill"
        ? ["identity", "grace period", "identity", "SIGKILL"]
        : ["identity", "grace period"]);
      assert.equal(query.mock.callCount(), scenario === "graceful exit" ? 1 : scenario === "force kill" ? 2 : 3);
    });
  }
});

test("a detached worker's completion survives a slow launcher record write", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-launch-race-"));
  const previousJobs = process.env.PI_ORACLE_JOBS_DIR;
  process.env.PI_ORACLE_JOBS_DIR = join(root, "jobs");
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if (previousJobs === undefined) delete process.env.PI_ORACLE_JOBS_DIR;
    else process.env.PI_ORACLE_JOBS_DIR = previousJobs;
    await rm(root, { recursive: true, force: true });
  });
  const { job, jobDir } = await createJobRecord({
    provider: "chatgpt", cwd: root, prompt: "fast worker", config: DEFAULT_ORACLE_CONFIG,
  });
  const driverPath = join(root, "quick-driver.ts");
  await writeFile(driverPath, 'export const run = async () => ({ responseText: "finished", artifacts: [] });\n');
  await mkdir(join(root, "data", "state"), { recursive: true });
  await writeFile(join(root, "data", "state", "chatgpt.json"), '{"cookies":[]}');
  const rename = fs.rename;
  t.mock.method(fs, "rename", async (from: Parameters<typeof rename>[0], to: Parameters<typeof rename>[1]) => {
    // A delayed launcher rename lets the real detached worker finish first.
    if (to === getJobJsonPath(jobDir)) {
      for (let attempt = 0; attempt < 40 && readJob(job.id)?.status !== "complete"; attempt++) await sleep(25);
    }
    return rename(from, to);
  });
  syncBuiltinESMExports();
  await spawnDetachedWorker(WORKER_SCRIPT, jobDir, { env: {
    PI_ORACLE_DATA_DIR: join(root, "data"),
    PI_ORACLE_DRIVER_MODULE: driverPath,
    PI_ORACLE_AGENT_BROWSER_BIN: "/usr/bin/true",
  } });
  for (let attempt = 0; attempt < 40 && readJob(job.id)?.status !== "complete"; attempt++) await sleep(25);
  assert.equal(readJob(job.id)?.status, "complete");
});

test("a follow-up waiting for its conversation does not take an unrelated job's slot", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-capacity-"));
  const previousJobs = process.env.PI_ORACLE_JOBS_DIR;
  const previousBin = process.env.PI_ORACLE_AGENT_BROWSER_BIN;
  process.env.PI_ORACLE_JOBS_DIR = join(root, "jobs");
  process.env.PI_ORACLE_AGENT_BROWSER_BIN = "/usr/bin/true";
  t.after(async () => {
    if (previousJobs === undefined) delete process.env.PI_ORACLE_JOBS_DIR;
    else process.env.PI_ORACLE_JOBS_DIR = previousJobs;
    if (previousBin === undefined) delete process.env.PI_ORACLE_AGENT_BROWSER_BIN;
    else process.env.PI_ORACLE_AGENT_BROWSER_BIN = previousBin;
    await rm(root, { recursive: true, force: true });
  });
  const config = { ...DEFAULT_ORACLE_CONFIG, browser: { ...DEFAULT_ORACLE_CONFIG.browser, maxConcurrentJobs: 2 } };
  const shared = { provider: "chatgpt" as const, cwd: root, prompt: "capacity", config };
  const chatUrl = "https://chatgpt.com/c/same-conversation";
  const running = await createJobRecord({ ...shared, id: "aaaa-running", chatUrl });
  const followUp = await createJobRecord({ ...shared, id: "bbbb-follow-up", chatUrl });
  const independent = await createJobRecord({ ...shared, id: "cccc-independent" });
  const identity = { workerPid: process.pid, workerStartToken: await getProcessStartToken(process.pid) };
  await writeJsonAtomic(getJobJsonPath(running.jobDir), { ...running.job, ...identity, status: "running" });
  await writeJsonAtomic(getJobJsonPath(followUp.jobDir), { ...followUp.job, ...identity });

  const events = new EventEmitter();
  const started = once(events, "start");
  const run = runWorkerJob(independent.jobDir, {
    skipAuthStateCheck: true,
    driver: {
      run: async () => {
        events.emit("start");
        return { responseText: "unrelated job ran", artifacts: [] };
      },
    },
  });
  const startedWithoutWaiting = await Promise.race([started.then(() => true), sleep(750, false)]);
  await writeJsonAtomic(getJobJsonPath(running.jobDir), { ...running.job, status: "complete" });
  await run;
  assert.equal(startedWithoutWaiting, true, "the unrelated worker should start while the conversation is busy");
});

test("two workers cannot both claim the last slot before either publishes running", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-admission-race-"));
  const previousJobs = process.env.PI_ORACLE_JOBS_DIR;
  const previousBin = process.env.PI_ORACLE_AGENT_BROWSER_BIN;
  process.env.PI_ORACLE_JOBS_DIR = root;
  process.env.PI_ORACLE_AGENT_BROWSER_BIN = "/usr/bin/true";
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if (previousJobs === undefined) delete process.env.PI_ORACLE_JOBS_DIR;
    else process.env.PI_ORACLE_JOBS_DIR = previousJobs;
    if (previousBin === undefined) delete process.env.PI_ORACLE_AGENT_BROWSER_BIN;
    else process.env.PI_ORACLE_AGENT_BROWSER_BIN = previousBin;
    await rm(root, { recursive: true, force: true });
  });
  const config = { ...DEFAULT_ORACLE_CONFIG, browser: { ...DEFAULT_ORACLE_CONFIG.browser, maxConcurrentJobs: 1 } };
  const input = { provider: "chatgpt" as const, cwd: root, prompt: "admission", config };
  const earlier = await createJobRecord({ ...input, id: "aaaa-earlier" });
  const later = await createJobRecord({ ...input, id: "bbbb-later" });
  const events = new EventEmitter();
  const beforePublish = once(events, "publishing");
  const rename = fs.rename;
  t.mock.method(fs, "rename", async (from: Parameters<typeof rename>[0], to: Parameters<typeof rename>[1]) => {
    if (to === getJobJsonPath(later.jobDir) && JSON.parse(await readFile(from, "utf8")).status === "running") {
      events.emit("publishing");
      await once(events, "publish");
    }
    return rename(from, to);
  });
  syncBuiltinESMExports();

  let running = 0;
  let maxRunning = 0;
  const options = {
    skipAuthStateCheck: true,
    driver: { run: async () => {
      maxRunning = Math.max(maxRunning, ++running);
      await sleep(500);
      running--;
      return { responseText: "finished", artifacts: [] };
    } },
  };
  const first = runWorkerJob(later.jobDir, options);
  await beforePublish;
  const second = runWorkerJob(earlier.jobDir, options);
  // Let the earlier record acquire its worker identity while "running" is still unpublished.
  for (let attempt = 0; attempt < 40 && !readJob(earlier.job.id)?.workerPid; attempt++) await sleep(10);
  await sleep(100);
  events.emit("publish");
  const results = await Promise.all([first, second]);
  assert.deepEqual(results.map((job) => job.status), ["complete", "complete"]);
  assert.equal(maxRunning, 1);
});

test("worker enforces single-writer lock, runs as detached Node 24 TS process, and supports verified cancel", async (t) => {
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

  await mkdir(join(root, "data", "state"), { recursive: true });
  await writeFile(getOracleStatePath("chatgpt"), JSON.stringify({ cookies: [] }));

  // 1. In-process worker run verifies exclusive lock prevents duplicate concurrent execution.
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

  let runCount = 0;
  const slowDriver: ProviderDriver = {
    async run(ctx) {
      runCount += 1;
      await sleep(150);
      await ctx.onArchiveUploaded();
      await ctx.onConversation({ chatUrl: "https://chatgpt.com/c/abc-123" });
      return { responseText: "Clean greenfield answer.", chatUrl: "https://chatgpt.com/c/abc-123", artifacts: [] };
    },
  };

  const [r1, r2] = await Promise.all([
    runWorkerJob(dir1, { driver: slowDriver }),
    runWorkerJob(dir1, { driver: slowDriver }),
  ]);
  assert.equal(runCount, 1);
  const finished = r1.status === "complete" ? r1 : r2;
  assert.equal(finished.status, "complete");
  assert.equal(finished.conversationId, "abc-123");
  assert.equal(finished.archiveDeletedAfterUpload, true);
  assert.equal(existsSync(archivePath), false);
  assert.equal((await readFile(finished.responsePath, "utf8")).trim(), "Clean greenfield answer.");

  // 2. Detached native Node 24 .ts worker process completes cleanly.
  // Also verify safe-storage env vars are scrubbed across BOTH spawnDetachedWorker and runAgentBrowser subprocesses.
  const prevChromeSecret = process.env.SWEET_COOKIE_CHROME_SAFE_STORAGE_PASSWORD;
  const prevBraveSecret = process.env.SWEET_COOKIE_BRAVE_SAFE_STORAGE_PASSWORD;
  const prevEdgeSecret = process.env.SWEET_COOKIE_EDGE_SAFE_STORAGE_PASSWORD;
  const prevBin = process.env.PI_ORACLE_AGENT_BROWSER_BIN;
  process.env.SWEET_COOKIE_CHROME_SAFE_STORAGE_PASSWORD = "leaked-chrome-secret";
  process.env.SWEET_COOKIE_BRAVE_SAFE_STORAGE_PASSWORD = "leaked-brave-secret";
  process.env.SWEET_COOKIE_EDGE_SAFE_STORAGE_PASSWORD = "leaked-edge-secret";
  t.after(() => {
    if (prevChromeSecret === undefined) delete process.env.SWEET_COOKIE_CHROME_SAFE_STORAGE_PASSWORD;
    else process.env.SWEET_COOKIE_CHROME_SAFE_STORAGE_PASSWORD = prevChromeSecret;
    if (prevBraveSecret === undefined) delete process.env.SWEET_COOKIE_BRAVE_SAFE_STORAGE_PASSWORD;
    else process.env.SWEET_COOKIE_BRAVE_SAFE_STORAGE_PASSWORD = prevBraveSecret;
    if (prevEdgeSecret === undefined) delete process.env.SWEET_COOKIE_EDGE_SAFE_STORAGE_PASSWORD;
    else process.env.SWEET_COOKIE_EDGE_SAFE_STORAGE_PASSWORD = prevEdgeSecret;
    if (prevBin === undefined) delete process.env.PI_ORACLE_AGENT_BROWSER_BIN;
    else process.env.PI_ORACLE_AGENT_BROWSER_BIN = prevBin;
    resetAgentBrowserCommandCache();
  });

  const envProbeBin = join(root, "env-probe.sh");
  await writeFile(
    envProbeBin,
    `#!/bin/sh
exec ${JSON.stringify(process.execPath)} -e 'console.log(JSON.stringify({ chrome: process.env.SWEET_COOKIE_CHROME_SAFE_STORAGE_PASSWORD ?? null, brave: process.env.SWEET_COOKIE_BRAVE_SAFE_STORAGE_PASSWORD ?? null, edge: process.env.SWEET_COOKIE_EDGE_SAFE_STORAGE_PASSWORD ?? null, dataDir: process.env.PI_ORACLE_DATA_DIR ?? null }))'
`,
  );
  await chmod(envProbeBin, 0o755);
  process.env.PI_ORACLE_AGENT_BROWSER_BIN = envProbeBin;
  resetAgentBrowserCommandCache();
  const probeRes = await runAgentBrowser([], { timeoutMs: 5_000 });
  assert.equal(probeRes.code, 0);
  const probeEnv = JSON.parse(probeRes.stdout.trim()) as {
    chrome: string | null;
    brave: string | null;
    edge: string | null;
    dataDir: string | null;
  };
  assert.equal(probeEnv.chrome, null);
  assert.equal(probeEnv.brave, null);
  assert.equal(probeEnv.edge, null);
  assert.equal(probeEnv.dataDir, join(root, "data"));

  const mockDriverPath = join(root, "mock-driver.ts");
  await writeFile(
    mockDriverPath,
    `export async function run(ctx: any) {
      await ctx.onPhase("awaiting_response");
      const leaked = [
        process.env.SWEET_COOKIE_CHROME_SAFE_STORAGE_PASSWORD,
        process.env.SWEET_COOKIE_BRAVE_SAFE_STORAGE_PASSWORD,
        process.env.SWEET_COOKIE_EDGE_SAFE_STORAGE_PASSWORD,
      ].filter(Boolean);
      return { responseText: "Detached TS worker OK: " + ctx.prompt + " leaked=" + leaked.length, chatUrl: "https://chatgpt.com/c/detached-1", artifacts: [] };
    }\n`,
  );

  const { job: job2, jobDir: dir2 } = await createJobRecord({
    provider: "chatgpt",
    tier: "instant",
    cwd: root,
    prompt: "hello-detached",
    config: DEFAULT_ORACLE_CONFIG,
  });

  const spawned = await spawnDetachedWorker(resolve(WORKER_SCRIPT), dir2, {
    env: {
      PI_ORACLE_JOBS_DIR: join(root, "jobs"),
      PI_ORACLE_DATA_DIR: join(root, "data"),
      PI_ORACLE_DRIVER_MODULE: mockDriverPath,
    },
  });
  assert.ok(spawned.pid > 0);
  assert.ok(spawned.startToken);

  let finalJob: OracleJob | undefined;
  for (let i = 0; i < 60; i += 1) {
    finalJob = readJob(job2.id);
    if (finalJob && (finalJob.status === "complete" || finalJob.status === "failed")) break;
    await sleep(100);
  }
  assert.equal(finalJob?.status, "complete");
  assert.equal((await readFile(job2.responsePath, "utf8")).trim(), "Detached TS worker OK: hello-detached leaked=0");

  // 3. Verified SIGTERM cancellation of a live detached worker persists terminal cancelled state.
  const hangingDriverPath = join(root, "hang-driver.ts");
  await writeFile(
    hangingDriverPath,
    `import { setTimeout as sleep } from "node:timers/promises";
    export async function run(ctx: any) {
      await ctx.onPhase("awaiting_response");
      await sleep(60_000, undefined, { signal: ctx.signal });
      return { responseText: "never", artifacts: [] };
    }\n`,
  );
  const { job: job3, jobDir: dir3 } = await createJobRecord({
    provider: "chatgpt",
    tier: "instant",
    cwd: root,
    prompt: "cancel-me",
    config: DEFAULT_ORACLE_CONFIG,
  });
  await spawnDetachedWorker(resolve(WORKER_SCRIPT), dir3, {
    env: {
      PI_ORACLE_JOBS_DIR: join(root, "jobs"),
      PI_ORACLE_DATA_DIR: join(root, "data"),
      PI_ORACLE_DRIVER_MODULE: hangingDriverPath,
    },
  });
  for (let i = 0; i < 40; i += 1) {
    const j = readJob(job3.id);
    if (j?.phase === "awaiting_response") break;
    await sleep(50);
  }
  const cancelled = await cancelJob(job3.id);
  assert.equal(cancelled.status, "cancelled");
  assert.ok(cancelled.completedAt);
  assert.equal(readJob(job3.id)?.status, "cancelled");
});

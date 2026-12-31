import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { existsSync } from "node:fs";
import fs, {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  utimes,
  writeFile,
  type FileChangeInfo,
} from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { fauxProvider, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
  expectRecord,
  failedWatch,
  mockStartTokenQuery,
  parseRecord,
  withDeadline,
} from "../support.ts";
import {
  authenticateProvider,
  authProbeFields,
  getAuthLockPath,
  hasProviderAuthState,
  isTransientNavigationError,
  readProviderAuthMeta,
} from "../../extensions/oracle/auth.ts";
import { BrowserSession } from "../../extensions/oracle/browser.ts";
import {
  DEFAULT_ORACLE_CONFIG,
  getOracleStateMetaPath,
  getOracleStatePath,
} from "../../extensions/oracle/config.ts";
import oracleExtension from "../../extensions/oracle/index.ts";
import {
  JobWatcher,
  acquireExclusiveProcessLock,
  cancelJob,
  claimJobNotification,
  cleanJobDir,
  createJobRecord,
  getCancelMarkerPath,
  getJobDir,
  getJobJsonPath,
  getProcessIdentity,
  getWorkerLockPath,
  isJobWorkerAlive,
  isTrackedProcessAlive,
  listJobs,
  normalizeConversationKey,
  pruneExpiredJobs,
  readJob,
  readJobRecord,
  reconcileDeadWorker,
  releaseExclusiveProcessLock,
  resolveJobByIdOrPrefix,
  spawnDetachedWorker,
  tryAcquireExclusiveProcessLock,
  writeJsonAtomic,
  writeTextAtomic,
  type OracleJob,
} from "../../extensions/oracle/jobs.ts";
import { isLockHeld } from "../../extensions/oracle/process.ts";
import {
  formatStatusReport,
  formatWakeupContent,
  fullResponseText,
  terminalJobResult,
} from "../../extensions/oracle/results.ts";

async function getProcessStartToken(pid: number): Promise<string> {
  const identity = await getProcessIdentity(pid);
  assert.equal(identity.status, "verified");
  return identity.token;
}

function setTestEnv(t: TestContext, name: string, value: string) {
  const previous = process.env[name];
  process.env[name] = value;
  t.after(() => {
    if (previous === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = previous;
    }
  });
}

await test("only a boolean sign-in result and string profile fields are trusted", () => {
  assert.deepEqual(authProbeFields({ authenticated: "false", accountHint: {}, userAgent: 1 }), {
    authenticated: false,
  });
  const valid = { authenticated: true, accountHint: "account", userAgent: "agent" };
  assert.deepEqual(authProbeFields(valid), valid);
});

await test("auth probes fail immediately on closed tabs, CLI failures and malformed results", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-probe-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  setTestEnv(t, "PI_ORACLE_DATA_DIR", root);
  setTestEnv(t, "PI_ORACLE_AGENT_BROWSER_BIN", "/usr/bin/true");
  const config = { ...DEFAULT_ORACLE_CONFIG, auth: { pollMs: 5, timeoutMs: 100 } };
  for (const [result, expected] of [
    [new Error("Target page closed"), /sign-in window was closed/],
    [new Error("Tab closed"), /sign-in window was closed/],
    [
      new Error("agent-browser exited 1 (--session oracle-auth-chatgpt eval): command not found"),
      /ChatGPT.*agent-browser exited 1.*command not found/,
    ],
    ["{", /ChatGPT.*invalid JSON/i],
    ["undefined", /ChatGPT.*invalid/i],
  ] as const) {
    await t.test(String(result), async (subtest) => {
      const probe = subtest.mock.method(BrowserSession.prototype, "evalRaw", async () => {
        if (result instanceof Error) {
          throw result;
        }
        return result;
      });
      await assert.rejects(authenticateProvider("chatgpt", config), expected);
      assert.equal(probe.mock.callCount(), 1);
      assert.equal(existsSync(getAuthLockPath("chatgpt")), false);
    });
  }
});

await test("process start tokens are normalized to UTC across time zones", async (t) => {
  setTestEnv(t, "TZ", "UTC");
  const utc = await getProcessStartToken(process.pid);
  assert.ok(utc.length > 0);
  process.env["TZ"] = "America/Los_Angeles";
  assert.equal(await getProcessStartToken(process.pid), utc);

  if (process.platform !== "linux" && process.platform !== "win32") {
    assert.match(utc, /^ps-utc:/);
  }
  assert.equal(await isTrackedProcessAlive(process.pid, utc), true);
  assert.equal(await isTrackedProcessAlive(process.pid, "ps-utc:Thu Jan 1 00:00:00 1970"), false);
});

await test("auth helpers read saved state/meta, enforce exclusive auth lock, and classify transient errors", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-auth-rt-"));
  setTestEnv(t, "PI_ORACLE_DATA_DIR", join(root, "oracle-data"));
  t.after(() => rm(root, { recursive: true, force: true }));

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
  assert.equal(meta.userAgent, "Mozilla/5.0 TestChrome/158");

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

await test("job IDs and prefixes cannot escape the jobs directory", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-job-id-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  setTestEnv(t, "PI_ORACLE_JOBS_DIR", join(root, "jobs"));
  const { job } = await createJobRecord({
    id: "valid-id",
    provider: "grok",
    cwd: root,
    prompt: "test",
    config: DEFAULT_ORACLE_CONFIG,
  });
  await writeJsonAtomic(getJobJsonPath(join(root, "outside")), job);
  for (const id of ["x/../../outside", "x/../oracle-valid-id", "x/y", "x\\y", "a..b"]) {
    assert.partialDeepStrictEqual(resolveJobByIdOrPrefix(id), { error: { code: "job_not_found" } });
    assert.throws(() => getJobDir(id), /invalid.*job/i);
  }
  assert.partialDeepStrictEqual(resolveJobByIdOrPrefix("valid"), { job: { id: job.id } });
});

await test("atomic writes remove temporary output when rename fails", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-rename-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = join(root, "target");
  await mkdir(target);
  await assert.rejects(writeTextAtomic(target, "new"), /EISDIR|EEXIST|EPERM/);
  assert.deepEqual(await fs.readdir(root), ["target"]);
});

await test("atomic writes and lock creation clean up partially written files", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-partial-write-"));
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await rm(root, { recursive: true, force: true });
  });
  const target = join(root, "target");
  const open = fs.open;
  t.mock.method(fs, "open", async (...args: Parameters<typeof open>) => {
    const file = await open(...args);
    if (args[1] === "wx") {
      const write = file.writeFile.bind(file);
      t.mock.method(file, "writeFile", async () => {
        await write("partial");
        throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      });
    }
    return file;
  });
  syncBuiltinESMExports();
  await assert.rejects(writeTextAtomic(target, "new"), /disk full/);
  await assert.rejects(acquireExclusiveProcessLock(join(root, "lock")), /disk full/);
  assert.deepEqual(await fs.readdir(root), []);
});

await test("wakeups and reads distinguish missing and unreadable saved answers", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-unreadable-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { job } = await createJobRecord({
    provider: "chatgpt",
    cwd: root,
    prompt: "test",
    config: DEFAULT_ORACLE_CONFIG,
    agentDir: root,
  });
  job.status = "complete";
  assert.match(formatWakeupContent(job), /empty response/);
  assert.partialDeepStrictEqual(terminalJobResult(job).details, { responseText: "" });
  await mkdir(job.responsePath);
  const result = terminalJobResult(job);
  assert.equal(result.isError, true);
  assert.ok("error" in result.details);
  assert.match(result.details.error ?? "", /could not read the saved answer.*EISDIR/i);
  for (const text of [
    formatWakeupContent(job),
    fullResponseText(job),
    JSON.stringify(result.content),
  ]) {
    assert.match(text, /could not read the saved answer.*EISDIR/i);
    assert.doesNotMatch(text, /empty response/);
  }
});

await test("jobs verify process start token (PID reuse safety), handle missing-PID reconciliation, and clean external archives", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-jobs-rt-"));
  setTestEnv(t, "PI_ORACLE_JOBS_DIR", join(root, "jobs"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const selfToken = await getProcessStartToken(process.pid);
  assert.ok(selfToken.length > 0);
  assert.equal(await isTrackedProcessAlive(process.pid, selfToken), true);
  assert.equal(await isTrackedProcessAlive(process.pid, "stale-wrong-token"), false);
  assert.equal(await isTrackedProcessAlive(process.pid, undefined), false);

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

  const claims = await Promise.all([
    claimJobNotification(dirA),
    claimJobNotification(dirA),
    claimJobNotification(dirA),
  ]);
  assert.equal(claims.filter(Boolean).length, 1);

  await writeJsonAtomic(getJobJsonPath(dirA), {
    ...jobA,
    status: "running",
    phase: "awaiting_response",
    workerPid: process.pid,
    workerStartToken: "wrong-boot-token",
  } satisfies OracleJob);
  const runningJob = readJob(jobA.id);
  assert.ok(runningJob);
  const reconciled = await reconcileDeadWorker(runningJob);
  assert.equal(reconciled.status, "failed");
  assert.match(reconciled.error ?? "", /exited unexpectedly/i);
  assert.equal(existsSync(externalArchive), false, "reconciliation must remove the archive");

  const cleanedA = await cleanJobDir(jobA.id);
  assert.equal(cleanedA.removed, true);
  assert.equal(existsSync(externalArchive), false);

  const newJob = readJob(jobB.id);
  assert.ok(newJob);
  assert.equal(
    (await reconcileDeadWorker(newJob)).status,
    "queued",
    "a new record is still starting",
  );
  const oldCreation = new Date(Date.now() - 60 * 60_000).toISOString();
  await writeJsonAtomic(getJobJsonPath(dirB), {
    ...jobB,
    createdAt: oldCreation,
    updatedAt: oldCreation,
  });
  const staleJob = readJob(jobB.id);
  assert.ok(staleJob);
  const reconciledNoPid = await reconcileDeadWorker(staleJob);
  assert.equal(reconciledNoPid.status, "failed");
  assert.match(reconciledNoPid.error ?? "", /never started/i);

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
    phase: "awaiting_response",
    workerPid: process.pid,
    workerStartToken: selfToken,
  } satisfies OracleJob);
  const refused = await cleanJobDir(jobLive.id);
  assert.equal(refused.removed, false);

  const staleLockPath = join(root, "stale-race.lock");
  await writeFile(
    staleLockPath,
    JSON.stringify({
      pid: process.pid,
      startToken: "dead-old-token",
      nonce: "stale-1",
      acquiredAt: new Date().toISOString(),
    }),
  );
  const lockWinners = await Promise.all(
    Array.from({ length: 5 }, () => acquireExclusiveProcessLock(staleLockPath)),
  );
  const acquired = lockWinners.filter((entry): entry is NonNullable<typeof entry> =>
    Boolean(entry),
  );
  assert.equal(
    acquired.length,
    1,
    "concurrent stale-lock reclaim must grant lock to exactly one winner",
  );
  assert.ok(acquired[0]);
  await releaseExclusiveProcessLock(staleLockPath, acquired[0].nonce);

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

await test("dead-worker reconciliation records a retained archive cleanup warning", async (t) => {
  await using cleanup = new AsyncDisposableStack();
  const root = await mkdtemp(join(tmpdir(), "oracle-reconcile-archive-"));
  cleanup.defer(() => rm(root, { recursive: true, force: true }));
  setTestEnv(t, "PI_ORACLE_JOBS_DIR", join(root, "jobs"));
  const archivePath = join(root, "retained-context.tar.zst");
  await writeFile(archivePath, "context");
  const { job, jobDir } = await createJobRecord({
    provider: "chatgpt",
    cwd: root,
    prompt: "Check cleanup failure",
    archivePath,
    config: DEFAULT_ORACLE_CONFIG,
  });
  await writeTextAtomic(getCancelMarkerPath(jobDir), "\n");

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
  await using cleanup = new AsyncDisposableStack();
  const root = await mkdtemp(join(tmpdir(), "oracle-reconcile-cancel-"));
  cleanup.defer(() => rm(root, { recursive: true, force: true }));
  setTestEnv(t, "PI_ORACLE_JOBS_DIR", join(root, "jobs"));
  const archivePath = join(root, "retained-context.tar.zst");
  await writeFile(archivePath, "context");
  const { job, jobDir } = await createJobRecord({
    provider: "chatgpt",
    cwd: root,
    prompt: "Cancel during archive removal",
    archivePath,
    config: DEFAULT_ORACLE_CONFIG,
  });
  const stale = { ...job, createdAt: new Date(0).toISOString() };
  await writeJsonAtomic(getJobJsonPath(jobDir), stale);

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
  const cancelled = await cancelJob(job.id);
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.error, "Cancelled by user.");
  assert.equal(existsSync(archivePath), false);
  resume.resolve(undefined);
  assert.deepEqual(await reconciling, cancelled);
  assert.deepEqual(readJob(job.id), cancelled);
});

await test("a paused launcher survives reconciliation but cannot overwrite cancellation", async (t) => {
  await using cleanup = new AsyncDisposableStack();
  const root = await mkdtemp(join(tmpdir(), "oracle-cancel-launch-"));
  cleanup.defer(() => rm(root, { recursive: true, force: true }));
  setTestEnv(t, "PI_ORACLE_JOBS_DIR", join(root, "jobs"));
  const { job, jobDir } = await createJobRecord({
    provider: "chatgpt",
    cwd: root,
    prompt: "Cancel during launch",
    config: DEFAULT_ORACLE_CONFIG,
  });
  const stale = { ...job, createdAt: new Date(0).toISOString() };
  await writeJsonAtomic(getJobJsonPath(jobDir), stale);
  const workerPath = join(root, "waiting-worker.mjs");
  await writeFile(
    workerPath,
    'process.once("message", () => process.exit(0));\nprocess.once("disconnect", () => process.exit(0));\n',
  );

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
  assert.equal(readJob(job.id)?.workerPid, undefined);
  assert.equal(
    await isJobWorkerAlive(stale),
    true,
    "a publishing job still occupies its queue slot",
  );
  assert.equal((await reconcileDeadWorker(stale)).status, "queued");
  const cancelled = await cancelJob(job.id);
  assert.equal(cancelled.status, "cancelled");
  resume.resolve(undefined);
  await settledLaunch;
  assert.deepEqual(readJob(job.id), cancelled);
  await assert.rejects(launching, /Oracle worker launch cancelled/);
  assert.equal(await isTrackedProcessAlive(identity.pid, identity.startToken), false);
});

await test("session startup can share one scanned job snapshot across pruning and watching", async (t) => {
  await using cleanup = new AsyncDisposableStack();
  const root = await mkdtemp(join(tmpdir(), "oracle-shared-snapshot-"));
  cleanup.defer(() => rm(root, { recursive: true, force: true }));
  setTestEnv(t, "PI_ORACLE_JOBS_DIR", join(root, "jobs"));

  const oldCompleted = new Date(Date.now() - 40 * 86_400_000).toISOString();
  const { job: expired, jobDir: expiredDir } = await createJobRecord({
    provider: "chatgpt",
    tier: "instant",
    cwd: join(root, "proj-a"),
    sessionId: "sess-shared-prune",
    prompt: "Expired run",
    config: DEFAULT_ORACLE_CONFIG,
  });
  await writeJsonAtomic(getJobJsonPath(expiredDir), {
    ...expired,
    status: "complete",
    phase: "complete",
    completedAt: oldCompleted,
  } satisfies OracleJob);

  const { job: snapshotJob, jobDir: snapshotDir } = await createJobRecord({
    provider: "grok",
    mode: "fast",
    cwd: join(root, "proj-b"),
    sessionId: "sess-shared-watch",
    prompt: "Snapshot completion",
    config: DEFAULT_ORACLE_CONFIG,
  });
  await writeJsonAtomic(getJobJsonPath(snapshotDir), {
    ...snapshotJob,
    status: "running",
    phase: "awaiting_response",
  } satisfies OracleJob);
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
  cleanup.defer(() => watcher.dispose());
  await watcher.syncSessionJobs(shared);
  assert.deepEqual(delivered, [`${snapshotJob.id}:complete`]);
  assert.equal(watcher.isWatching, false);
});

await test("JobWatcher uses event-driven fs.watch with zero idle watchers, handles errors safely, and recovers across restart", async (t) => {
  await using cleanup = new AsyncDisposableStack();
  const root = await mkdtemp(join(tmpdir(), "oracle-watcher-rt-"));
  cleanup.defer(() => rm(root, { recursive: true, force: true }));
  setTestEnv(t, "PI_ORACLE_JOBS_DIR", join(root, "jobs"));

  const delivered: string[] = [];
  const errors: unknown[] = [];
  let failOnce = false;
  const deliveries = new EventEmitter();
  const watcher = new JobWatcher({
    sessionId: "sess-restart",
    livenessIntervalMs: 25,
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
  cleanup.defer(() => watcher.dispose());

  await watcher.syncSessionJobs();
  assert.equal(watcher.activeCount, 0);
  assert.equal(watcher.isWatching, false);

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

  await watcher.syncSessionJobs();
  assert.deepEqual(delivered, [`${finishedJob.id}:complete`]);
  assert.equal(watcher.isWatching, false);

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
    phase: "awaiting_response",
    workerPid: process.pid,
    workerStartToken: selfToken,
  } satisfies OracleJob);

  const secondDelivered = once(deliveries, liveJob.id);
  watcher.track(liveJob.id);
  assert.equal(watcher.isWatching, true);
  await setImmediate();

  failOnce = true;
  await writeJsonAtomic(getJobJsonPath(liveDir), {
    ...liveJob,
    status: "complete",
    phase: "complete",
    completedAt: new Date().toISOString(),
  } satisfies OracleJob);

  await withDeadline(secondDelivered, 2_000, () => assert.fail("live completion not delivered"));
  await setImmediate();
  assert.equal(delivered.length, 2);
  assert.equal(errors.length, 2);
  assert.equal(watcher.activeCount, 0);
  assert.equal(watcher.isWatching, false);

  const sigkillDelivered = Promise.withResolvers<OracleJob>();
  const killWatcher = new JobWatcher({
    sessionId: "sess-sigkill",
    livenessIntervalMs: 20,
    onJobTerminal: (j) => sigkillDelivered.resolve(j),
  });
  cleanup.defer(() => killWatcher.dispose());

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
  const dummyToken = await getProcessStartToken(pid);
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
    workerPid: pid,
    workerStartToken: dummyToken,
  } satisfies OracleJob);

  killWatcher.track(killedJob.id);
  assert.equal(killWatcher.isWatching, true);
  process.kill(pid, "SIGKILL");
  await once(dummyWorker, "exit");

  const reconciledKill = await withDeadline(sigkillDelivered.promise, 2_000, () =>
    assert.fail("SIGKILL worker not reconciled"),
  );
  await setImmediate();
  assert.equal(reconciledKill.status, "failed");
  assert.equal(killWatcher.isWatching, false);
});

await test("JobWatcher catches atomic completion during the initial non-terminal state check", async (t) => {
  await using cleanup = new AsyncDisposableStack();
  const root = await mkdtemp(join(tmpdir(), "oracle-watcher-arm-"));
  cleanup.defer(() => rm(root, { recursive: true, force: true }));
  const { job, jobDir } = await createJobRecord({
    provider: "chatgpt",
    cwd: root,
    prompt: "watch arming",
    config: DEFAULT_ORACLE_CONFIG,
    agentDir: root,
  });
  const delivered = Promise.withResolvers<OracleJob>();
  const watcher = new JobWatcher({ agentDir: root, onJobTerminal: delivered.resolve });
  cleanup.defer(() => watcher.dispose());
  const initialRead = Promise.withResolvers<undefined>();
  const completionWritten = Promise.withResolvers<undefined>();
  cleanup.defer(() => completionWritten.resolve(undefined));
  const checkJob = watcher.checkJob.bind(watcher);
  t.mock.method(
    watcher,
    "checkJob",
    async (id: string) => {
      const terminal = await checkJob(id);
      initialRead.resolve(undefined);
      await completionWritten.promise;
      return terminal;
    },
    { times: 1 },
  );

  watcher.track(job.id);
  await initialRead.promise;
  await writeJsonAtomic(getJobJsonPath(jobDir), { ...job, status: "complete", phase: "complete" });
  completionWritten.resolve(undefined);
  await withDeadline(
    delivered.promise.then((current) => assert.equal(current.id, job.id)),
    1_000,
    () => assert.fail("completion missed by native watcher"),
  );
  await setImmediate();
  assert.equal(watcher.activeCount, 0);
});

await test("JobWatcher treats the first macOS watch event as a wakeup even for an unrelated filename", async (t) => {
  await using cleanup = new AsyncDisposableStack();
  const root = await mkdtemp(join(tmpdir(), "oracle-watcher-darwin-first-"));
  cleanup.defer(() => rm(root, { recursive: true, force: true }));
  cleanup.defer(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  t.mock.property(process, "platform", "darwin");

  let activeController: ReadableStreamDefaultController<FileChangeInfo<string>> | undefined;
  const emitEvent = (filename: string) => {
    assert.ok(activeController, "expected active watcher stream");
    activeController.enqueue({ eventType: "rename", filename });
  };
  const fakeWatch = (
    _path: Parameters<typeof fs.watch>[0],
    options?: Parameters<typeof fs.watch>[1],
  ): NodeJS.AsyncIterator<FileChangeInfo<string>> => {
    const signal = typeof options === "object" ? options.signal : undefined;
    let onAbort: (() => void) | undefined;
    const stream = new ReadableStream<FileChangeInfo<string>>({
      start(controller) {
        activeController = controller;
        onAbort = () => {
          if (activeController === controller) {
            activeController = undefined;
          }
          controller.error(signal?.reason);
        };
        if (signal?.aborted === true) {
          onAbort();
          return;
        }
        signal?.addEventListener("abort", onAbort, { once: true });
      },
      cancel() {
        if (onAbort) {
          signal?.removeEventListener("abort", onAbort);
        }
      },
    });
    return stream[Symbol.asyncIterator]();
  };
  t.mock.method(fs, "watch", fakeWatch);
  syncBuiltinESMExports();

  await t.test(
    "delivers completion when a missed job.json rename is followed by worker.lock",
    async (subtest) => {
      const { job, jobDir } = await createJobRecord({
        provider: "chatgpt",
        cwd: root,
        prompt: "darwin missed rename",
        config: DEFAULT_ORACLE_CONFIG,
        agentDir: root,
      });
      const delivered = Promise.withResolvers<OracleJob>();
      const watcher = new JobWatcher({
        agentDir: root,
        livenessIntervalMs: 60_000,
        onJobTerminal: delivered.resolve,
        onError: delivered.reject,
      });
      subtest.after(() => watcher.dispose());
      const initialDone = Promise.withResolvers<undefined>();
      const origCheck = watcher.checkJob.bind(watcher);
      subtest.mock.method(
        watcher,
        "checkJob",
        async (id: string) => {
          const result = await origCheck(id);
          initialDone.resolve(undefined);
          return result;
        },
        { times: 1 },
      );

      watcher.track(job.id);
      await initialDone.promise;
      await writeJsonAtomic(getJobJsonPath(jobDir), {
        ...job,
        status: "complete",
        phase: "complete",
      });
      // First event is unrelated (e.g., worker.lock cleanup) and arrives before the 200ms recheck.
      emitEvent("worker.lock");

      const result = await withDeadline(delivered.promise, 1_000, () =>
        assert.fail("completion stalled after unrelated first macOS watch event"),
      );
      assert.equal(result.id, job.id);
      assert.equal(result.status, "complete");
      await setImmediate();
      assert.equal(watcher.activeCount, 0);
    },
  );

  await t.test(
    "still ignores subsequent unrelated filenames after the first wakeup",
    async (subtest) => {
      const { job, jobDir } = await createJobRecord({
        provider: "chatgpt",
        cwd: root,
        prompt: "darwin subsequent filter",
        config: DEFAULT_ORACLE_CONFIG,
        agentDir: root,
      });
      const delivered = Promise.withResolvers<OracleJob>();
      const watcher = new JobWatcher({
        agentDir: root,
        livenessIntervalMs: 60_000,
        onJobTerminal: delivered.resolve,
        onError: delivered.reject,
      });
      subtest.after(() => watcher.dispose());
      let checks = 0;
      const checkCountChanged = () => {
        checks += 1;
      };
      const origCheck = watcher.checkJob.bind(watcher);
      const secondCheckDone = Promise.withResolvers<undefined>();
      subtest.mock.method(watcher, "checkJob", async (id: string) => {
        checkCountChanged();
        const result = await origCheck(id);
        if (checks === 2) {
          secondCheckDone.resolve(undefined);
        }
        return result;
      });

      watcher.track(job.id);
      // First unrelated event wakes up once while job is still queued.
      emitEvent("worker.lock");
      await withDeadline(secondCheckDone.promise, 1_000, () =>
        assert.fail("first macOS event did not trigger wakeup check"),
      );
      // Subsequent unrelated event must be filtered out without re-reading job.json.
      emitEvent("worker.lock");
      await setImmediate();
      await setImmediate();
      assert.equal(checks, 2);

      await writeJsonAtomic(getJobJsonPath(jobDir), {
        ...job,
        status: "complete",
        phase: "complete",
      });
      emitEvent("job.json");
      const result = await withDeadline(delivered.promise, 1_000, () =>
        assert.fail("completion missed on subsequent job.json event"),
      );
      assert.equal(result.id, job.id);
      assert.equal(checks, 3);
    },
  );
});

await test("JobWatcher follows a live worker through an invalid record and atomic replacement", async () => {
  await using cleanup = new AsyncDisposableStack();
  const root = await mkdtemp(join(tmpdir(), "oracle-watcher-recovery-"));
  cleanup.defer(() => rm(root, { recursive: true, force: true }));
  const { job, jobDir } = await createJobRecord({
    provider: "chatgpt",
    cwd: root,
    prompt: "watch recovery",
    config: DEFAULT_ORACLE_CONFIG,
    agentDir: root,
  });
  const lockPath = getWorkerLockPath(jobDir);
  const lock = await acquireExclusiveProcessLock(lockPath);
  assert.ok(lock);
  cleanup.defer(() => releaseExclusiveProcessLock(lockPath, lock.nonce));
  const path = getJobJsonPath(jobDir);
  await writeFile(path, "{");
  await utimes(path, 1, 1);
  const delivered = Promise.withResolvers<OracleJob>();
  const watcher = new JobWatcher({
    agentDir: root,
    onJobTerminal: delivered.resolve,
    onError: delivered.reject,
  });
  cleanup.defer(() => watcher.dispose());
  watcher.track(job.id);
  assert.equal(await watcher.checkJob(job.id), false);
  assert.equal(watcher.activeCount, 1);
  await writeJsonAtomic(path, { ...job, status: "complete", phase: "complete" });
  const result = await withDeadline(delivered.promise, 2_000, () =>
    assert.fail("lost the replacement record"),
  );
  assert.equal(result.id, job.id);
  assert.equal(result.status, "complete");
});

await test("JobWatcher keeps polling after EMFILE and delivers later completion", async (t) => {
  await using cleanup = new AsyncDisposableStack();
  const root = await mkdtemp(join(tmpdir(), "oracle-watcher-emfile-"));
  cleanup.defer(() => rm(root, { recursive: true, force: true }));
  const { job, jobDir } = await createJobRecord({
    provider: "chatgpt",
    cwd: root,
    prompt: "watch fallback",
    config: DEFAULT_ORACLE_CONFIG,
    agentDir: root,
  });
  const failure = Object.assign(new Error("too many open files"), { code: "EMFILE" });
  cleanup.defer(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  t.mock.method(fs, "watch", () => failedWatch(failure));
  syncBuiltinESMExports();
  const failed = Promise.withResolvers<unknown>();
  const delivered = Promise.withResolvers<OracleJob>();
  const watcher = new JobWatcher({
    agentDir: root,
    livenessIntervalMs: 20,
    onError: failed.resolve,
    onJobTerminal: delivered.resolve,
  });
  cleanup.defer(() => watcher.dispose());

  watcher.track(job.id);
  assert.equal(await failed.promise, failure);
  assert.equal(watcher.activeCount, 1);
  await writeJsonAtomic(getJobJsonPath(jobDir), { ...job, status: "complete", phase: "complete" });
  await withDeadline(
    delivered.promise.then((current) => assert.equal(current.id, job.id)),
    1_000,
    () => assert.fail("completion missed by fallback sweep"),
  );
  await setImmediate();
  assert.equal(watcher.activeCount, 0);
});

await test("JobWatcher isolates per-job read errors in the fallback sweep so other jobs still deliver", async (t) => {
  await using cleanup = new AsyncDisposableStack();
  const root = await mkdtemp(join(tmpdir(), "oracle-watcher-sweep-isolate-"));
  cleanup.defer(() => rm(root, { recursive: true, force: true }));
  const { job: blockedJob, jobDir: blockedDir } = await createJobRecord({
    provider: "chatgpt",
    cwd: root,
    prompt: "unreadable job",
    config: DEFAULT_ORACLE_CONFIG,
    agentDir: root,
  });
  const { job: healthyJob, jobDir: healthyDir } = await createJobRecord({
    provider: "chatgpt",
    cwd: root,
    prompt: "healthy job",
    config: DEFAULT_ORACLE_CONFIG,
    agentDir: root,
  });
  const eacces = Object.assign(new Error("permission denied"), { code: "EACCES" });
  const originalLstat = fs.lstat;
  cleanup.defer(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  t.mock.method(fs, "watch", () =>
    failedWatch(Object.assign(new Error("too many open files"), { code: "EMFILE" })),
  );
  t.mock.method(fs, "lstat", async (...args: Parameters<typeof fs.lstat>) => {
    if (String(args[0]) === getJobJsonPath(blockedDir)) {
      throw eacces;
    }
    return originalLstat(...args);
  });
  syncBuiltinESMExports();
  await writeFile(getJobJsonPath(blockedDir), "{", "utf8");
  const errors: unknown[] = [];
  const delivered = Promise.withResolvers<OracleJob>();
  const watcher = new JobWatcher({
    agentDir: root,
    livenessIntervalMs: 20,
    onError: (err) => errors.push(err),
    onJobTerminal: delivered.resolve,
  });
  cleanup.defer(() => watcher.dispose());

  watcher.track(blockedJob.id);
  watcher.track(healthyJob.id);
  await writeJsonAtomic(getJobJsonPath(healthyDir), {
    ...healthyJob,
    status: "complete",
    phase: "complete",
  });
  await withDeadline(
    delivered.promise.then((current) => assert.equal(current.id, healthyJob.id)),
    1_000,
    () => assert.fail("healthy job completion blocked by unreadable sibling job"),
  );
  assert.ok(errors.includes(eacces), "per-job EACCES error was reported to onError");
  assert.equal(
    watcher.activeCount,
    1,
    "unreadable job stays tracked while healthy job was delivered",
  );
});

await test("a live POSIX lock stays exclusive when its identity is unavailable", async (t) => {
  let available = true;
  const query = mockStartTokenQuery(t, "darwin", async () => {
    if (!available) {
      throw Object.assign(new Error("ps unavailable"), { code: "ENOENT" });
    }
    return "Thu Dec 10 20:00:00 2026\n";
  });

  const root = await mkdtemp(join(tmpdir(), "oracle-live-posix-lock-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const lockPath = join(root, "worker.lock");
  const acquired = await acquireExclusiveProcessLock(lockPath);
  assert.ok(acquired);
  assert.equal(acquired.startToken, "ps-utc:Thu Dec 10 20:00:00 2026");
  assert.equal(query.mock.calls[0]?.arguments[2]?.timeout, undefined);
  assert.equal(query.mock.calls[0]?.arguments[2]?.maxBuffer, undefined);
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

await test("Windows keeps jobs and locks for live PIDs whose creation time is unavailable", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-win-identity-"));
  setTestEnv(t, "PI_ORACLE_JOBS_DIR", join(root, "jobs"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let creationTime: string | undefined = "639000000000000001";
  const query = mockStartTokenQuery(t, "win32", async () => {
    await setImmediate();
    if (creationTime === undefined) {
      throw new Error("creation-time query failed");
    }
    return `${creationTime}\r\n`;
  });

  const pendingToken = getProcessStartToken(process.pid);
  assert.ok(pendingToken instanceof Promise);
  const startToken = await pendingToken;
  assert.equal(startToken, "win32:639000000000000001");
  const firstQuery = query.mock.calls[0];
  assert.ok(firstQuery);
  const [file, , options] = firstQuery.arguments;
  assert.match(file, /\\powershell\.exe$/i);
  assert.equal(options.timeout, 3_000);
  const pendingLiveness = isTrackedProcessAlive(process.pid, startToken);
  assert.ok(pendingLiveness instanceof Promise);
  assert.equal(await pendingLiveness, true);
  assert.equal(await isTrackedProcessAlive(process.pid, "win32:639000000000000000"), false);
  creationTime = undefined;

  const { job, jobDir } = await createJobRecord({
    provider: "chatgpt",
    cwd: root,
    prompt: "live Windows worker",
    config: DEFAULT_ORACLE_CONFIG,
  });
  const lockPath = getWorkerLockPath(jobDir);
  for (const token of [startToken, undefined]) {
    const running: OracleJob = {
      ...job,
      status: "running",
      phase: "awaiting_response",
      workerPid: process.pid,
      workerStartToken: token,
    };
    await writeJsonAtomic(getJobJsonPath(jobDir), running);
    assert.equal(await isJobWorkerAlive(running), true);
    assert.equal(await isTrackedProcessAlive(process.pid, token), false);
    assert.equal((await reconcileDeadWorker(running)).status, "running");
    await assert.rejects(cancelJob(job.id), /process identity could not be verified/);
    assert.equal(readJob(job.id)?.status, "running");

    await writeFile(
      lockPath,
      JSON.stringify({ pid: process.pid, startToken: token, nonce: "live-owner" }),
    );
    assert.equal(await acquireExclusiveProcessLock(lockPath), undefined);
    assert.equal(parseRecord(await readFile(lockPath, "utf8"))["nonce"], "live-owner");
    const withLockOnly = { ...running };
    delete withLockOnly.workerPid;
    delete withLockOnly.workerStartToken;
    await writeJsonAtomic(getJobJsonPath(jobDir), withLockOnly);
    assert.equal((await reconcileDeadWorker(withLockOnly)).status, "running");
  }
});

await test("readJobRecord rejects contradictory provider/tier/status/phase/timestamp fields and propagates non-SyntaxError parse throws", async (t) => {
  await using cleanup = new AsyncDisposableStack();
  const root = await mkdtemp(join(tmpdir(), "oracle-job-record-"));
  cleanup.defer(() => rm(root, { recursive: true, force: true }));
  cleanup.defer(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  setTestEnv(t, "PI_ORACLE_JOBS_DIR", join(root, "jobs"));
  setTestEnv(t, "PI_ORACLE_DATA_DIR", join(root, "oracle-data"));

  const { job: chatGptJob, jobDir: chatGptDir } = await createJobRecord({
    provider: "chatgpt",
    tier: "pro",
    cwd: root,
    prompt: "valid chatgpt",
    config: DEFAULT_ORACLE_CONFIG,
    agentDir: root,
  });
  const { job: grokJob, jobDir: grokDir } = await createJobRecord({
    provider: "grok",
    mode: "fast",
    cwd: root,
    prompt: "valid grok",
    config: DEFAULT_ORACLE_CONFIG,
    agentDir: root,
  });

  assert.equal(readJobRecord(chatGptDir).state, "ok");
  assert.equal(readJobRecord(grokDir).state, "ok");

  const invalidCases: ReadonlyArray<{
    name: string;
    dir: string;
    record: Record<string, unknown>;
  }> = [
    { name: "grok with chatgpt tier", dir: grokDir, record: { ...grokJob, tier: "pro" } },
    { name: "chatgpt with grok mode", dir: chatGptDir, record: { ...chatGptJob, mode: "fast" } },
    {
      name: "complete status with uploading phase",
      dir: chatGptDir,
      record: { ...chatGptJob, status: "complete", phase: "uploading" },
    },
    {
      name: "running status with queued phase",
      dir: chatGptDir,
      record: { ...chatGptJob, status: "running", phase: "queued" },
    },
    {
      name: "running status with complete phase",
      dir: chatGptDir,
      record: { ...chatGptJob, status: "running", phase: "complete" },
    },
    {
      name: "calendar-invalid ISO timestamp",
      dir: chatGptDir,
      record: { ...chatGptJob, createdAt: "2026-02-30T00:00:00.000Z" },
    },
    {
      name: "non-ISO timestamp",
      dir: chatGptDir,
      record: { ...chatGptJob, updatedAt: "not-a-timestamp" },
    },
  ];

  for (const scenario of invalidCases) {
    await writeFile(getJobJsonPath(scenario.dir), JSON.stringify(scenario.record));
    assert.deepEqual(
      readJobRecord(scenario.dir),
      { state: "invalid", reason: "missing or invalid job fields" },
      `expected rejection for ${scenario.name}`,
    );
  }

  await writeFile(getJobJsonPath(chatGptDir), "{");
  assert.deepEqual(readJobRecord(chatGptDir), { state: "invalid", reason: "invalid JSON" });

  await writeFile(getJobJsonPath(chatGptDir), JSON.stringify(chatGptJob));
  const parseFault = new RangeError("unexpected json parse fault");
  t.mock.method(JSON, "parse", () => {
    throw parseFault;
  });
  assert.throws(
    () => readJobRecord(chatGptDir),
    (error: unknown) => error === parseFault,
  );
});

await test(
  "unreadable POSIX lock file (0o000) is treated as held and never reclaimed",
  { skip: process.platform === "win32" || process.getuid?.() === 0 },
  async () => {
    await using cleanup = new AsyncDisposableStack();
    const root = await mkdtemp(join(tmpdir(), "oracle-unreadable-lock-"));
    const lockPath = join(root, "worker.lock");
    cleanup.defer(() => rm(root, { recursive: true, force: true }));
    cleanup.defer(() => chmod(lockPath, 0o600).catch(() => undefined));

    await writeFile(
      lockPath,
      JSON.stringify({
        pid: process.pid,
        startToken: "dead-old-token",
        nonce: "dead-owner",
        acquiredAt: new Date().toISOString(),
      }),
    );
    await chmod(lockPath, 0o000);

    assert.equal(await isLockHeld(lockPath), true);
    assert.equal(await acquireExclusiveProcessLock(lockPath), undefined);

    await chmod(lockPath, 0o600);
    assert.equal(await isLockHeld(lockPath), false);
  },
);

await test("tryAcquireExclusiveProcessLock distinguishes unreadable locks and only rejects unreadable reclaim mutex during dead-lock reclaim", async () => {
  await using cleanup = new AsyncDisposableStack();
  const root = await mkdtemp(join(tmpdir(), "oracle-try-lock-"));
  cleanup.defer(() => rm(root, { recursive: true, force: true }));
  const lockPath = join(root, "admission.lock");
  const reclaimPath = `${lockPath}.reclaim`;

  await writeFile(reclaimPath, "{corrupt-reclaim");
  const uncontended = await tryAcquireExclusiveProcessLock(lockPath);
  assert.equal(uncontended.status, "acquired");
  const contended = await tryAcquireExclusiveProcessLock(lockPath);
  assert.deepEqual(contended, { status: "held" });
  await releaseExclusiveProcessLock(lockPath, uncontended.lock.nonce);

  await writeFile(
    lockPath,
    JSON.stringify({
      pid: process.pid,
      startToken: "dead-old-token",
      nonce: "dead-owner",
      acquiredAt: new Date().toISOString(),
    }),
  );
  const blockedReclaim = await tryAcquireExclusiveProcessLock(lockPath);
  assert.deepEqual(blockedReclaim, { status: "unreadable", path: reclaimPath });
  assert.equal(existsSync(lockPath), true);
  assert.equal(existsSync(reclaimPath), true);

  await rm(reclaimPath, { force: true });
  await writeFile(lockPath, "{corrupt-lock");
  const corruptMain = await tryAcquireExclusiveProcessLock(lockPath);
  assert.deepEqual(corruptMain, { status: "unreadable", path: lockPath });
  assert.equal(existsSync(lockPath), true);
});

await test("auth state checks reject directories at saved state and metadata paths", async (t) => {
  await using cleanup = new AsyncDisposableStack();
  const root = await mkdtemp(join(tmpdir(), "oracle-auth-dir-"));
  cleanup.defer(() => rm(root, { recursive: true, force: true }));
  setTestEnv(t, "PI_ORACLE_DATA_DIR", join(root, "oracle-data"));

  const statePath = getOracleStatePath("chatgpt", root);
  const metaPath = getOracleStateMetaPath("chatgpt", root);
  await mkdir(statePath, { recursive: true });
  await mkdir(metaPath, { recursive: true });

  assert.equal(hasProviderAuthState("chatgpt", root), false);
  assert.throws(
    () => readProviderAuthMeta("chatgpt", root),
    /Could not read chatgpt auth metadata/,
  );
});

await test("dispatch rejects conflicting follow-up targets, status renders >20 rows with limit=100, and cancel on completed job does not report Cancelled", async (t) => {
  await using cleanup = new AsyncDisposableStack();
  const root = await mkdtemp(join(tmpdir(), "oracle-dispatch-results-"));
  cleanup.defer(() => rm(root, { recursive: true, force: true }));
  const projectDir = join(root, "project");
  const agentDir = join(root, "agent");
  const dataDir = join(root, "oracle-data");
  const jobsDir = join(root, "jobs");
  await mkdir(projectDir, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await mkdir(join(dataDir, "state"), { recursive: true });
  await mkdir(jobsDir, { recursive: true });
  setTestEnv(t, "PI_CODING_AGENT_DIR", agentDir);
  setTestEnv(t, "PI_ORACLE_DATA_DIR", dataDir);
  setTestEnv(t, "PI_ORACLE_JOBS_DIR", jobsDir);
  setTestEnv(t, "PI_OFFLINE", "1");

  const jobs: OracleJob[] = [];
  for (let i = 0; i < 25; i += 1) {
    const id = `job-${String(i).padStart(2, "0")}-0000-4000-8000-000000000000`;
    const { job, jobDir } = await createJobRecord({
      id,
      provider: "chatgpt",
      tier: "instant",
      cwd: projectDir,
      prompt: `Job ${i}`,
      config: DEFAULT_ORACLE_CONFIG,
    });
    const completed: OracleJob = {
      ...job,
      status: "complete",
      phase: "complete",
      completedAt: new Date(Date.UTC(2026, 11, 30, 0, i)).toISOString(),
    };
    await writeJsonAtomic(getJobJsonPath(jobDir), completed);
    jobs.push(completed);
  }

  const defaultReport = formatStatusReport(projectDir, jobs, DEFAULT_ORACLE_CONFIG);
  assert.equal(defaultReport.split("\n").filter((line) => line.startsWith("- job-")).length, 20);
  assert.match(defaultReport, /\.\.\.and 5 older jobs\./);

  const fullReport = formatStatusReport(projectDir, jobs, DEFAULT_ORACLE_CONFIG, 100);
  assert.equal(fullReport.split("\n").filter((line) => line.startsWith("- job-")).length, 25);
  assert.doesNotMatch(fullReport, /older jobs/);

  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: false },
    retry: { enabled: false },
  });
  const loader = new DefaultResourceLoader({
    cwd: projectDir,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [oracleExtension],
  });
  await loader.reload();
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    modelsStorePath: join(agentDir, "models-store.json"),
    allowModelNetwork: false,
  });
  const faux = fauxProvider();
  modelRuntime.registerNativeProvider(faux.provider);
  const { session } = await createAgentSession({
    cwd: projectDir,
    agentDir,
    modelRuntime,
    resourceLoader: loader,
    model: faux.getModel(),
    settingsManager,
    sessionManager: SessionManager.inMemory(projectDir),
    tools: ["oracle_*"],
  });
  cleanup.defer(async () => {
    try {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    } finally {
      session.dispose();
    }
  });
  await session.bindExtensions({ mode: "json" });

  const findTool = (name: string) => {
    const tool = session.agent.state.tools.find((candidate) => candidate.name === name);
    assert.ok(tool, `expected tool ${name}`);
    return tool;
  };

  const preflight = findTool("oracle_preflight");
  const submit = findTool("oracle_submit");
  const statusTool = findTool("oracle_status");
  const cancelTool = findTool("oracle_cancel");

  const firstJob = jobs[0];
  assert.ok(firstJob);
  const conflictArgs = {
    followUpJobId: firstJob.id,
    chatGptConversationId: "conv-conflict-123",
  };
  const conflictPreflight = await preflight.execute("conflict-preflight", conflictArgs);
  assert.equal(conflictPreflight.isError, true);
  expectRecord(conflictPreflight.structuredContent);
  assert.equal(conflictPreflight.structuredContent["ready"], false);
  const blocker = conflictPreflight.structuredContent["blocker"];
  assert.ok(typeof blocker === "string");
  assert.match(blocker, /Specify either followUpJobId or chatGptConversationId, not both/i);

  const conflictSubmit = await submit.execute("conflict-submit", {
    ...conflictArgs,
    prompt: "Should fail before dispatch",
  });
  assert.equal(conflictSubmit.isError, true);
  expectRecord(conflictSubmit.structuredContent);
  assert.equal(conflictSubmit.structuredContent["code"], "conflicting_follow_up_targets");

  const statusRes = await statusTool.execute("status-100", { limit: 100 });
  assert.notEqual(statusRes.isError, true);
  expectRecord(statusRes.structuredContent);
  const returnedJobs = statusRes.structuredContent["jobs"];
  assert.ok(Array.isArray(returnedJobs));
  assert.equal(returnedJobs.length, 25);
  const statusText = statusRes.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("\n");
  assert.equal(statusText.split("\n").filter((line) => line.startsWith("- job-")).length, 25);

  const directCancel = await cancelJob(firstJob.id);
  assert.equal(directCancel.status, "complete");
  assert.equal(existsSync(getCancelMarkerPath(getJobDir(firstJob.id))), false);

  const cancelRes = await cancelTool.execute("cancel-completed", { jobId: firstJob.id });
  expectRecord(cancelRes.structuredContent);
  assert.equal(cancelRes.structuredContent["cancelled"], false);
  assert.equal(cancelRes.structuredContent["status"], "complete");
  const cancelText = cancelRes.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("\n");
  assert.doesNotMatch(cancelText, /\bCancelled\b/);
  assert.match(cancelText, /not cancellable.*already complete/i);
});

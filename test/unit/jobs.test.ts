import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { existsSync } from "node:fs";
import fs, {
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
import { failedWatch, mockStartTokenQuery, parseRecord, withDeadline } from "../support.ts";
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
import {
  JobWatcher,
  acquireExclusiveProcessLock,
  cancelJob,
  claimJobNotification,
  cleanJobDir,
  createJobRecord,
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
  reconcileDeadWorker,
  releaseExclusiveProcessLock,
  resolveJobByIdOrPrefix,
  writeJsonAtomic,
  writeTextAtomic,
  type OracleJob,
} from "../../extensions/oracle/jobs.ts";
import {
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
  process.env.TZ = "America/Los_Angeles";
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
  const write = fs.writeFile;
  t.mock.method(fs, "writeFile", async (path: string) => {
    await write(path, "partial");
    throw new Error("disk full");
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

await test("session startup can share one scanned job snapshot across pruning and watching", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-shared-snapshot-"));
  setTestEnv(t, "PI_ORACLE_JOBS_DIR", join(root, "jobs"));
  t.after(() => rm(root, { recursive: true, force: true }));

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
  t.after(() => watcher.dispose());
  await watcher.syncSessionJobs(shared);
  assert.deepEqual(delivered, [`${snapshotJob.id}:complete`]);
  assert.equal(watcher.isWatching, false);
});

await test("JobWatcher uses event-driven fs.watch with zero idle watchers, handles errors safely, and recovers across restart", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-watcher-rt-"));
  setTestEnv(t, "PI_ORACLE_JOBS_DIR", join(root, "jobs"));
  t.after(() => rm(root, { recursive: true, force: true }));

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
  t.after(() => watcher.dispose());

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
  t.after(() => killWatcher.dispose());

  const dummyWorker = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
  });
  const pid = dummyWorker.pid;
  assert.ok(pid !== undefined && pid !== 0);
  t.after(() => {
    try {
      if (dummyWorker.exitCode === null) {
        process.kill(pid, "SIGKILL");
      }
    } catch {
      // Already dead.
    }
  });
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
  const root = await mkdtemp(join(tmpdir(), "oracle-watcher-arm-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { job, jobDir } = await createJobRecord({
    provider: "chatgpt",
    cwd: root,
    prompt: "watch arming",
    config: DEFAULT_ORACLE_CONFIG,
    agentDir: root,
  });
  const delivered = Promise.withResolvers<OracleJob>();
  const watcher = new JobWatcher({ agentDir: root, onJobTerminal: delivered.resolve });
  t.after(() => watcher.dispose());
  const initialRead = Promise.withResolvers<undefined>();
  const completionWritten = Promise.withResolvers<undefined>();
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
  const root = await mkdtemp(join(tmpdir(), "oracle-watcher-darwin-first-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.mock.property(process, "platform", "darwin");

  const queuedEvents: Array<FileChangeInfo<string>> = [];
  const waiters: Array<PromiseWithResolvers<IteratorResult<FileChangeInfo<string>>>> = [];
  const emitEvent = (filename: string) => {
    const event: FileChangeInfo<string> = { eventType: "rename", filename };
    const waiter = waiters.shift();
    if (waiter) {
      waiter.resolve({ done: false, value: event });
    } else {
      queuedEvents.push(event);
    }
  };
  const fakeWatch = (
    _path: Parameters<typeof fs.watch>[0],
    options?: Parameters<typeof fs.watch>[1],
  ): NodeJS.AsyncIterator<FileChangeInfo<string>> => {
    const signal = typeof options === "object" ? options.signal : undefined;
    const abortError = () => Object.assign(new Error("aborted"), { name: "AbortError" });
    return {
      [Symbol.asyncIterator]() {
        return this;
      },
      next() {
        const queued = queuedEvents.shift();
        if (queued) {
          return Promise.resolve({ done: false as const, value: queued });
        }
        if (signal?.aborted === true) {
          return Promise.reject(abortError());
        }
        const pending = Promise.withResolvers<IteratorResult<FileChangeInfo<string>>>();
        signal?.addEventListener(
          "abort",
          () => {
            const index = waiters.indexOf(pending);
            if (index >= 0) {
              waiters.splice(index, 1);
            }
            pending.reject(abortError());
          },
          { once: true },
        );
        waiters.push(pending);
        return pending.promise;
      },
      async [Symbol.asyncDispose]() {
        // Synthetic watcher owns no file descriptor.
      },
    };
  };
  t.mock.method(fs, "watch", fakeWatch);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  await t.test(
    "delivers completion when a missed job.json rename is followed by worker.lock",
    async () => {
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
      t.after(() => watcher.dispose());
      const initialDone = Promise.withResolvers<undefined>();
      const origCheck = watcher.checkJob.bind(watcher);
      t.mock.method(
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

  await t.test("still ignores subsequent unrelated filenames after the first wakeup", async () => {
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
    t.after(() => watcher.dispose());
    let checks = 0;
    const checkCountChanged = () => {
      checks += 1;
    };
    const origCheck = watcher.checkJob.bind(watcher);
    const secondCheckDone = Promise.withResolvers<undefined>();
    t.mock.method(watcher, "checkJob", async (id: string) => {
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
  });
});

await test("JobWatcher follows a live worker through an invalid record and atomic replacement", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-watcher-recovery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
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
  t.after(() => releaseExclusiveProcessLock(lockPath, lock.nonce));
  const path = getJobJsonPath(jobDir);
  await writeFile(path, "{");
  await utimes(path, 1, 1);
  const delivered = Promise.withResolvers<OracleJob>();
  const watcher = new JobWatcher({
    agentDir: root,
    onJobTerminal: delivered.resolve,
    onError: delivered.reject,
  });
  t.after(() => watcher.dispose());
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
  const root = await mkdtemp(join(tmpdir(), "oracle-watcher-emfile-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { job, jobDir } = await createJobRecord({
    provider: "chatgpt",
    cwd: root,
    prompt: "watch fallback",
    config: DEFAULT_ORACLE_CONFIG,
    agentDir: root,
  });
  const failure = Object.assign(new Error("too many open files"), { code: "EMFILE" });
  t.mock.method(fs, "watch", () => failedWatch(failure));
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const failed = Promise.withResolvers<unknown>();
  const delivered = Promise.withResolvers<OracleJob>();
  const watcher = new JobWatcher({
    agentDir: root,
    livenessIntervalMs: 20,
    onError: failed.resolve,
    onJobTerminal: delivered.resolve,
  });
  t.after(() => watcher.dispose());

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
  const root = await mkdtemp(join(tmpdir(), "oracle-watcher-sweep-isolate-"));
  t.after(() => rm(root, { recursive: true, force: true }));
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
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  await writeFile(getJobJsonPath(blockedDir), "{", "utf8");
  const errors: unknown[] = [];
  const delivered = Promise.withResolvers<OracleJob>();
  const watcher = new JobWatcher({
    agentDir: root,
    livenessIntervalMs: 20,
    onError: (err) => errors.push(err),
    onJobTerminal: delivered.resolve,
  });
  t.after(() => watcher.dispose());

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
    assert.equal(parseRecord(await readFile(lockPath, "utf8")).nonce, "live-owner");
    const withLockOnly = { ...running };
    delete withLockOnly.workerPid;
    delete withLockOnly.workerStartToken;
    await writeJsonAtomic(getJobJsonPath(jobDir), withLockOnly);
    assert.equal((await reconcileDeadWorker(withLockOnly)).status, "running");
  }
});

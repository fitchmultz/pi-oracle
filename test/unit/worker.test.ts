import assert from "node:assert/strict";
import childProcess, { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import nativeFs, { existsSync } from "node:fs";
import fs, { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import timers, { setImmediate, setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { failedWatch, mockStartTokenQuery, parseRecord, withDeadline } from "../support.ts";
import { BrowserSession } from "../../extensions/oracle/browser.ts";
import { DEFAULT_ORACLE_CONFIG, getOracleStatePath } from "../../extensions/oracle/config.ts";
import {
  acquireExclusiveProcessLock,
  cancelJob,
  createJobRecord,
  getAdmissionLockPath,
  getCancelMarkerPath,
  getJobJsonPath,
  getProcessIdentity,
  getWorkerLockPath,
  readJob,
  releaseExclusiveProcessLock,
  spawnDetachedWorker,
  writeJsonAtomic,
  type OracleJob,
} from "../../extensions/oracle/jobs.ts";
import type { ProviderDriver } from "../../extensions/oracle/providers/types.ts";
import { runWorkerJob, type RunWorkerOptions } from "../../extensions/oracle/worker.ts";

const WORKER_SCRIPT = fileURLToPath(new URL("../../extensions/oracle/worker.ts", import.meta.url));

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

for (const { platform, recover, queries } of [
  { platform: "win32", recover: true, queries: 2 },
  { platform: "win32", recover: false, queries: 3 },
  { platform: "darwin", recover: false, queries: 1 },
] as const) {
  await test(
    recover
      ? "Windows worker launch retries identity and publishes it before starting the child"
      : `${platform} worker launch kills the waiting child without publishing an unverified PID`,
    async (t) => {
      const root = await mkdtemp(join(tmpdir(), "oracle-worker-launch-"));
      t.after(() => rm(root, { recursive: true, force: true }));
      const { job, jobDir } = await createJobRecord({
        provider: "chatgpt",
        cwd: root,
        prompt: "Worker launch",
        config: DEFAULT_ORACLE_CONFIG,
        agentDir: root,
      });
      const worker = join(root, "worker.mjs");
      const started = join(jobDir, "started");
      await writeFile(
        worker,
        `
        import { readFileSync, writeFileSync } from "node:fs";
        import { join } from "node:path";
        process.once("message", (message) => {
          if (message === "start") {
            writeFileSync(join(process.argv[2], "started"), readFileSync(join(process.argv[2], "job.json")));
          }
          process.exit();
        });
        process.once("disconnect", () => process.exit(2));
      `,
      );

      const pidsDuringLookup: (number | undefined)[] = [];
      const ticks = "639000000000000001";
      const lookup = mockStartTokenQuery(t, platform, async () => {
        pidsDuringLookup.push(readJob(job.id, root)?.workerPid);
        if (pidsDuringLookup.length === 1 || !recover) {
          throw new Error("creation-time query failed");
        }
        return `${ticks}\r\n`;
      });
      const spawnReal = spawn;
      let child: ReturnType<typeof spawn> | undefined;
      let exited: Promise<unknown[]> | undefined;
      const launch = t.mock.method(childProcess, "spawn", (...args: Parameters<typeof spawn>) => {
        child = spawnReal(...args);
        exited = once(child, "exit");
        return child;
      });
      syncBuiltinESMExports();
      t.after(() => {
        child?.kill();
      });

      const launching = spawnDetachedWorker(worker, jobDir, { agentDir: root, identityRetryMs: 5 });
      if (recover) {
        const launched = await launching;
        child?.ref();
        assert.equal(launched.startToken, `win32:${ticks}`);
        assert.deepEqual(await exited, [0, null]);
        const published = parseRecord(await readFile(started, "utf8"));
        assert.equal(published["workerPid"], launched.pid);
        assert.equal(published["workerStartToken"], launched.startToken);
      } else {
        await assert.rejects(launching, /Could not establish Oracle worker process identity/);
        child?.ref();
        assert.deepEqual(await exited, [null, "SIGKILL"]);
        assert.equal(existsSync(started), false);
        assert.deepEqual(readJob(job.id, root), JSON.parse(JSON.stringify(job)));
      }
      // Only a verified child can advance to taking the launcher's process lock.
      if (recover) {
        const lockQuery = lookup.mock.calls[queries]?.arguments[1].at(-1);
        assert.equal(lockQuery?.includes(`Get-Process -Id ${process.pid} `), true);
      }
      assert.deepEqual(pidsDuringLookup, Array(queries + Number(recover)).fill(undefined));
      assert.partialDeepStrictEqual(launch.mock.calls[0]?.arguments[2], { windowsHide: true });
      assert.equal(child?.connected, false);
    },
  );
}

await test("Windows worker launch aborts without releasing the waiting child when submission signal fires", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-win-abort-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { job, jobDir } = await createJobRecord({
    provider: "chatgpt",
    cwd: root,
    prompt: "Windows abort",
    config: DEFAULT_ORACLE_CONFIG,
    agentDir: root,
  });
  const worker = join(root, "worker.mjs");
  const started = join(jobDir, "started");
  await writeFile(
    worker,
    `
    import { writeFileSync } from "node:fs";
    import { join } from "node:path";
    process.once("message", (message) => {
      if (message === "start") writeFileSync(join(process.argv[2], "started"), "started");
      process.exit();
    });
    process.once("disconnect", () => process.exit(2));
  `,
  );

  const controller = new AbortController();
  const lookupStarted = Promise.withResolvers<undefined>();
  const lookup = Promise.withResolvers<string>();
  mockStartTokenQuery(t, "win32", async ({ signal }) => {
    assert.equal(signal, controller.signal);
    lookupStarted.resolve(undefined);
    return lookup.promise;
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
  t.after(() => {
    child?.kill();
  });

  const launching = spawnDetachedWorker(worker, jobDir, {
    agentDir: root,
    signal: controller.signal,
    identityRetryMs: 5,
  });
  await lookupStarted.promise;
  controller.abort();
  lookup.resolve("639000000000000001\r\n");

  await assert.rejects(
    launching,
    (error: unknown) => error instanceof Error && error.name === "AbortError",
  );
  child?.ref();
  assert.deepEqual(await exited, [null, "SIGKILL"]);
  assert.equal(existsSync(started), false);
  assert.deepEqual(readJob(job.id, root), JSON.parse(JSON.stringify(job)));
  assert.equal(child?.connected, false);
});

await test("a running worker aborts and releases its browser and lock after the cancel marker is written", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-cancel-marker-"));
  setTestEnv(t, "PI_ORACLE_JOBS_DIR", join(root, "jobs"));
  setTestEnv(t, "PI_ORACLE_DATA_DIR", join(root, "data"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const close = t.mock.method(BrowserSession.prototype, "close", async () => undefined);
  const { job, jobDir } = await createJobRecord({
    provider: "chatgpt",
    cwd: root,
    prompt: "cancel by marker",
    config: DEFAULT_ORACLE_CONFIG,
  });
  let observedAbort = false;
  const worker = await runWorkerJob(jobDir, {
    skipAuthStateCheck: true,
    driver: {
      async run({ signal }) {
        assert.equal(readJob(job.id)?.status, "running");
        assert.equal(signal.aborted, false);
        await writeFile(getCancelMarkerPath(jobDir), "");
        await sleep(2_000, undefined, { signal }).catch((error: unknown) => {
          if (!signal.aborted) {
            throw error;
          }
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

await test("a running worker still aborts on the cancel marker when directory watching fails", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-cancel-watch-fail-"));
  setTestEnv(t, "PI_ORACLE_JOBS_DIR", join(root, "jobs"));
  setTestEnv(t, "PI_ORACLE_DATA_DIR", join(root, "data"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const close = t.mock.method(BrowserSession.prototype, "close", async () => undefined);
  const { job, jobDir } = await createJobRecord({
    provider: "chatgpt",
    cwd: root,
    prompt: "cancel when watch fails",
    config: DEFAULT_ORACLE_CONFIG,
  });
  let observedAbort = false;
  const worker = await runWorkerJob(jobDir, {
    skipAuthStateCheck: true,
    watchDirectory: () => failedWatch(Object.assign(new Error("ENOSPC"), { code: "ENOSPC" })),
    driver: {
      async run({ signal }) {
        assert.equal(signal.aborted, false);
        await setImmediate();
        await writeFile(getCancelMarkerPath(jobDir), "");
        await sleep(2_000, undefined, { signal }).catch((error: unknown) => {
          if (!signal.aborted) {
            throw error;
          }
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

await test("Windows cancelJob gives the worker time to exit and only escalates after rechecking identity", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-win-cancel-poll-"));
  setTestEnv(t, "PI_ORACLE_JOBS_DIR", join(root, "jobs"));
  t.after(() => rm(root, { recursive: true, force: true }));

  for (const [scenario, expectedQueries] of [
    ["graceful exit", 1],
    ["force kill", 2],
    ["reused PID", 3],
  ] as const) {
    await t.test(scenario, async (subtest) => {
      const fixturePid = 987_654;
      const ticks = "639000000000000002";
      const events: string[] = [];
      const query = mockStartTokenQuery(subtest, "win32", async (_options, args) => {
        if (args.at(-1)?.includes(`Get-Process -Id ${process.pid} `) === true) {
          events.push("terminal lock");
          return "639000000000000004\n";
        }
        assert.equal(args.at(-1)?.includes(`Get-Process -Id ${fixturePid} `), true);
        if (scenario === "reused PID" && events.includes("identity")) {
          return "639000000000000003\n";
        }
        events.push("identity");
        return `${ticks}\r\n`;
      });
      const { job, jobDir } = await createJobRecord({
        provider: "chatgpt",
        cwd: root,
        prompt: "cancel poll",
        config: DEFAULT_ORACLE_CONFIG,
      });
      await writeJsonAtomic(getJobJsonPath(jobDir), {
        ...job,
        status: "running",
        phase: "awaiting_response",
        workerPid: fixturePid,
        workerStartToken: `win32:${ticks}`,
      } satisfies OracleJob);

      let now = Date.now();
      let probes = 0;
      subtest.mock.method(Date, "now", () => now);
      const realKill = process.kill.bind(process);
      subtest.mock.method(process, "kill", (pid: number, signal?: string | number) => {
        if (pid !== fixturePid) {
          return realKill(pid, signal);
        }
        if (signal !== 0) {
          events.push(String(signal));
          return true;
        }
        if (events.includes("identity") && ++probes === 3) {
          assert.equal(existsSync(getCancelMarkerPath(jobDir)), true);
          events.push("grace period");
          if (scenario !== "graceful exit") {
            now += 5_000;
          }
        }
        if ((scenario === "graceful exit" && probes >= 3) || events.includes("SIGKILL")) {
          throw Object.assign(new Error("No such process"), { code: "ESRCH" });
        }
        return true;
      });

      assert.equal((await cancelJob(job.id, undefined, { pollMs: 1 })).status, "cancelled");
      assert.deepEqual(
        events,
        scenario === "force kill"
          ? ["identity", "grace period", "identity", "SIGKILL", "terminal lock"]
          : ["identity", "grace period", "terminal lock"],
      );
      assert.equal(query.mock.callCount(), expectedQueries + 1);
    });
  }
});

await test("a detached worker's completion survives a slow launcher record write", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-launch-race-"));
  setTestEnv(t, "PI_ORACLE_JOBS_DIR", join(root, "jobs"));
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await rm(root, { recursive: true, force: true });
  });
  const { job, jobDir } = await createJobRecord({
    provider: "chatgpt",
    cwd: root,
    prompt: "fast worker",
    config: DEFAULT_ORACLE_CONFIG,
  });
  const driverPath = join(root, "quick-driver.ts");
  await writeFile(
    driverPath,
    'export const run = async () => ({ responseText: "finished", artifacts: [] });\n',
  );
  await mkdir(join(root, "data", "state"), { recursive: true });
  await writeFile(join(root, "data", "state", "chatgpt.json"), '{"cookies":[]}');

  // Delay the launcher's initial job.json rename long enough for an unguarded detached worker to finish,
  // proving --wait-for-launch holds the child until the launcher publishes identity (preventing a stale
  // queued rename from overwriting worker completion).
  const rename = fs.rename;
  const releaseLauncherRename = Promise.withResolvers<undefined>();
  const launcherPaused = Promise.withResolvers<undefined>();
  let paused = false;
  t.mock.method(
    fs,
    "rename",
    async (from: Parameters<typeof rename>[0], to: Parameters<typeof rename>[1]) => {
      if (to === getJobJsonPath(jobDir) && !paused) {
        paused = true;
        launcherPaused.resolve(undefined);
        await releaseLauncherRename.promise;
      }
      return rename(from, to);
    },
  );
  syncBuiltinESMExports();

  const launchPromise = spawnDetachedWorker(WORKER_SCRIPT, jobDir, {
    env: {
      PI_ORACLE_DATA_DIR: join(root, "data"),
      PI_ORACLE_DRIVER_MODULE: driverPath,
      PI_ORACLE_AGENT_BROWSER_BIN: "/usr/bin/true",
    },
  });
  try {
    await Promise.race([
      launcherPaused.promise,
      launchPromise.then(() => assert.fail("launcher never paused before publishing identity")),
    ]);
    for (let attempt = 0; attempt < 20 && readJob(job.id)?.status === "queued"; attempt++) {
      await sleep(15);
    }
    assert.equal(
      readJob(job.id)?.status,
      "queued",
      "worker must wait for IPC start until launcher writes identity",
    );
    assert.equal(readJob(job.id)?.workerPid, undefined);
    releaseLauncherRename.resolve(undefined);
    await launchPromise;

    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && readJob(job.id)?.status !== "complete") {
      await sleep(15);
    }
    assert.equal(readJob(job.id)?.status, "complete");
  } finally {
    releaseLauncherRename.resolve(undefined);
    const [launch] = await Promise.allSettled([launchPromise]);
    if (launch.status === "fulfilled") {
      await cancelJob(job.id);
    }
  }
});

for (const failure of ["open", "event"]) {
  await test(`capacity polling survives a watcher ${failure} failure`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "oracle-capacity-watch-"));
    setTestEnv(t, "PI_ORACLE_JOBS_DIR", root);
    t.after(async () => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      await rm(root, { recursive: true, force: true });
    });
    const { jobDir } = await createJobRecord({
      provider: "chatgpt",
      cwd: root,
      prompt: "wait",
      config: DEFAULT_ORACLE_CONFIG,
    });
    const lockPath = join(root, "admission.lock");
    const lock = await acquireExclusiveProcessLock(lockPath);
    assert.ok(lock);
    const close = t.mock.fn();
    t.mock.method(nativeFs, "watch", () => {
      const error = new Error("ENOSPC");
      if (failure === "open") {
        throw error;
      }
      const watcher = Object.assign(new EventEmitter(), { close });
      queueMicrotask(() => watcher.emit("error", error));
      return watcher;
    });
    const poll = t.mock.method(timers, "setTimeout", async () => {
      await releaseExclusiveProcessLock(lockPath, lock.nonce);
    });
    syncBuiltinESMExports();
    t.mock.method(BrowserSession.prototype, "close", async () => undefined);
    const job = await runWorkerJob(jobDir, {
      skipAuthStateCheck: true,
      driver: { run: async () => ({ responseText: "done", artifacts: [] }) },
    });
    assert.equal(job.status, "complete", job.error);
    assert.equal(poll.mock.calls[0]?.arguments[0], 15_000);
    assert.equal(close.mock.callCount(), failure === "open" ? 0 : 1);
  });
}

for (const failure of ["main", "reclaim"]) {
  await test(`worker fails explicitly without changing an unreadable admission ${failure} lock`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "oracle-admission-unreadable-"));
    setTestEnv(t, "PI_ORACLE_JOBS_DIR", join(root, "jobs"));
    setTestEnv(t, "PI_ORACLE_DATA_DIR", join(root, "data"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const { job, jobDir } = await createJobRecord({
      provider: "chatgpt",
      cwd: root,
      prompt: "Admission failure",
      config: DEFAULT_ORACLE_CONFIG,
    });

    const lockPath = getAdmissionLockPath();
    const staleOwner = JSON.stringify({
      pid: process.pid,
      startToken: "stale-start-token",
      nonce: "stale-owner",
    });
    const blockedPath = failure === "main" ? lockPath : `${lockPath}.reclaim`;
    const fixtureFile = failure === "main" ? join(lockPath, "preserve") : blockedPath;
    const contents = "{malformed-lock";
    if (failure === "main") {
      // A directory produces a real read error even when tests run as root.
      await mkdir(lockPath);
    } else {
      await writeFile(lockPath, staleOwner);
    }
    await writeFile(fixtureFile, contents);

    const running = runWorkerJob(jobDir, {
      skipAuthStateCheck: true,
      driver: { run: async () => assert.fail("driver ran without admission") },
    });
    let result: OracleJob | undefined;
    try {
      result = await withDeadline<OracleJob | undefined>(running, 2_000, () => undefined);
      assert.ok(result, `Worker did not stop with ${blockedPath} unreadable`);
    } finally {
      if (result === undefined) {
        await writeFile(getCancelMarkerPath(jobDir), "");
        await Promise.allSettled([running]);
      }
    }

    const message = `Oracle admission lock ${blockedPath} is unreadable or malformed.`;
    assert.equal(result.status, "failed");
    assert.equal(result.startedAt, undefined);
    assert.partialDeepStrictEqual(readJob(job.id), { status: "failed", error: message });
    assert.match(await readFile(job.workerLogPath, "utf8"), /Failed: Error: Oracle admission lock/);
    assert.equal(existsSync(getWorkerLockPath(jobDir)), false);
    assert.equal(await readFile(fixtureFile, "utf8"), contents);
    if (failure === "reclaim") {
      assert.equal(await readFile(lockPath, "utf8"), staleOwner);
    }
  });
}

await test("worker reports an unreadable job lock without writing job.json or the lock", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-worker-unreadable-"));
  setTestEnv(t, "PI_ORACLE_JOBS_DIR", join(root, "jobs"));
  setTestEnv(t, "PI_ORACLE_DATA_DIR", join(root, "data"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { jobDir } = await createJobRecord({
    provider: "chatgpt",
    cwd: root,
    prompt: "Worker lock failure",
    config: DEFAULT_ORACLE_CONFIG,
  });
  const jobPath = getJobJsonPath(jobDir);
  const original = await readFile(jobPath, "utf8");
  const lockPath = getWorkerLockPath(jobDir);
  const contents = "{malformed-lock";
  await writeFile(lockPath, contents);

  await assert.rejects(runWorkerJob(jobDir), {
    message: `Oracle worker lock ${lockPath} is unreadable or malformed.`,
  });
  assert.equal(await readFile(jobPath, "utf8"), original);
  assert.equal(await readFile(lockPath, "utf8"), contents);
});

await test("a follow-up waiting for its conversation does not take an unrelated job's slot", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-capacity-"));
  setTestEnv(t, "PI_ORACLE_JOBS_DIR", join(root, "jobs"));
  setTestEnv(t, "PI_ORACLE_AGENT_BROWSER_BIN", "/usr/bin/true");
  t.after(() => rm(root, { recursive: true, force: true }));

  const config = {
    ...DEFAULT_ORACLE_CONFIG,
    browser: { ...DEFAULT_ORACLE_CONFIG.browser, maxConcurrentJobs: 2 },
  };
  const shared = { provider: "chatgpt" as const, cwd: root, prompt: "capacity", config };
  const chatUrl = "https://chatgpt.com/c/same-conversation";
  const running = await createJobRecord({ ...shared, id: "aaaa-running", chatUrl });
  const followUp = await createJobRecord({ ...shared, id: "bbbb-follow-up", chatUrl });
  const independent = await createJobRecord({ ...shared, id: "cccc-independent" });
  const identity = {
    workerPid: process.pid,
    workerStartToken: await getProcessStartToken(process.pid),
  };
  await writeJsonAtomic(getJobJsonPath(running.jobDir), {
    ...running.job,
    ...identity,
    status: "running",
    phase: "awaiting_response",
  });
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
  const startedWithoutWaiting = await withDeadline(
    started.then(() => true),
    2_000,
    () => false,
  );
  await writeJsonAtomic(getJobJsonPath(running.jobDir), {
    ...running.job,
    status: "complete",
    phase: "complete",
  });
  await run;
  assert.equal(
    startedWithoutWaiting,
    true,
    "the unrelated worker should start while the conversation is busy",
  );
});

await test("two workers cannot both claim the last slot before either publishes running", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-admission-race-"));
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await rm(root, { recursive: true, force: true });
  });
  const jobsDir = join(root, "jobs");
  setTestEnv(t, "PI_ORACLE_JOBS_DIR", jobsDir);
  setTestEnv(t, "PI_ORACLE_AGENT_BROWSER_BIN", "/usr/bin/true");
  await mkdir(jobsDir, { recursive: true });

  const config = {
    ...DEFAULT_ORACLE_CONFIG,
    browser: { ...DEFAULT_ORACLE_CONFIG.browser, maxConcurrentJobs: 1 },
  };
  const input = { provider: "chatgpt" as const, cwd: root, prompt: "admission", config };
  const earlier = await createJobRecord({ ...input, id: "aaaa-earlier" });
  const later = await createJobRecord({ ...input, id: "bbbb-later" });
  const publishing = Promise.withResolvers<undefined>();
  const publish = Promise.withResolvers<undefined>();
  const rename = fs.rename;
  t.mock.method(
    fs,
    "rename",
    async (from: Parameters<typeof rename>[0], to: Parameters<typeof rename>[1]) => {
      if (
        to === getJobJsonPath(later.jobDir) &&
        parseRecord(await readFile(from, "utf8"))["status"] === "running"
      ) {
        publishing.resolve(undefined);
        await publish.promise;
      }
      return rename(from, to);
    },
  );
  syncBuiltinESMExports();

  let running = 0;
  let maxRunning = 0;
  const firstEnteredDriver = Promise.withResolvers<undefined>();
  const releaseFirstDriver = Promise.withResolvers<undefined>();
  const options: RunWorkerOptions = {
    skipAuthStateCheck: true,
    driver: {
      run: async () => {
        maxRunning = Math.max(maxRunning, ++running);
        if (maxRunning === 1 && running === 1) {
          firstEnteredDriver.resolve(undefined);
          await releaseFirstDriver.promise;
        }
        running--;
        return { responseText: "finished", artifacts: [] };
      },
    },
  };

  let second: Promise<OracleJob> | undefined;
  const first = runWorkerJob(later.jobDir, options);
  try {
    await Promise.race([
      publishing.promise,
      first.then(() => assert.fail("first worker never reached the running record write")),
    ]);
    second = runWorkerJob(earlier.jobDir, options);
    for (
      let attempt = 0;
      attempt < 50 && (readJob(earlier.job.id)?.workerPid ?? 0) === 0;
      attempt++
    ) {
      await sleep(5);
    }
    await setImmediate();
    publish.resolve(undefined);
    await Promise.race([
      firstEnteredDriver.promise,
      first.then(() => assert.fail("first worker never entered its driver")),
    ]);
    assert.equal(readJob(earlier.job.id)?.status, "queued");
    assert.equal(running, 1);
    releaseFirstDriver.resolve(undefined);

    const results = await Promise.all([first, second]);
    assert.deepEqual(
      results.map((job) => job.status),
      ["complete", "complete"],
    );
    assert.equal(maxRunning, 1);
  } finally {
    publish.resolve(undefined);
    releaseFirstDriver.resolve(undefined);
    await Promise.allSettled([first, second]);
  }
});

await test("worker enforces single-writer lock and cancelJob waits for detached worker exit cleanly", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-worker-rt-"));
  setTestEnv(t, "PI_ORACLE_JOBS_DIR", join(root, "jobs"));
  setTestEnv(t, "PI_ORACLE_DATA_DIR", join(root, "data"));
  t.after(() => rm(root, { recursive: true, force: true }));

  await mkdir(join(root, "data", "state"), { recursive: true });
  await writeFile(getOracleStatePath("chatgpt"), JSON.stringify({ cookies: [] }));

  // 1. In-process single-writer lock prevents duplicate concurrent execution.
  const archivePath = join(root, "context.tar.zst");
  await writeFile(archivePath, "dummy-archive");
  const { jobDir: dir1 } = await createJobRecord({
    provider: "chatgpt",
    tier: "instant",
    cwd: root,
    prompt: "Explain this code",
    archivePath,
    config: DEFAULT_ORACLE_CONFIG,
  });

  let runCount = 0;
  const entered = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  const gatedDriver: ProviderDriver = {
    async run(ctx) {
      runCount += 1;
      entered.resolve(undefined);
      await release.promise;
      await ctx.onArchiveUploaded();
      await ctx.onConversation({ chatUrl: "https://chatgpt.com/c/abc-123" });
      return {
        responseText: "Clean greenfield answer.",
        chatUrl: "https://chatgpt.com/c/abc-123",
        artifacts: [],
      };
    },
  };

  const p1 = runWorkerJob(dir1, { driver: gatedDriver });
  await entered.promise;
  const p2 = runWorkerJob(dir1, { driver: gatedDriver });
  await p2;
  release.resolve(undefined);
  const r1 = await p1;
  assert.equal(runCount, 1);
  assert.equal(r1.status, "complete");
  assert.equal(r1.conversationId, "abc-123");
  assert.equal(r1.archiveDeletedAfterUpload, true);
  assert.equal(existsSync(archivePath), false);
  assert.equal((await readFile(r1.responsePath, "utf8")).trim(), "Clean greenfield answer.");

  // 2. Verified SIGTERM cancellation of a live detached worker waits until process exit and lock cleanup.
  const hangingDriverPath = join(root, "hang-driver.ts");
  await writeFile(
    hangingDriverPath,
    `import { setTimeout as sleep } from "node:timers/promises";
    export async function run(ctx: { onPhase: (phase: string) => Promise<void>; signal: AbortSignal }) {
      await ctx.onPhase("awaiting_response");
      await sleep(60_000, undefined, { signal: ctx.signal });
      return { responseText: "never", artifacts: [] };
    }\n`,
  );
  const { job: job2, jobDir: dir2 } = await createJobRecord({
    provider: "chatgpt",
    tier: "instant",
    cwd: root,
    prompt: "cancel-me",
    config: DEFAULT_ORACLE_CONFIG,
  });
  const spawned = await spawnDetachedWorker(resolve(WORKER_SCRIPT), dir2, {
    env: {
      PI_ORACLE_JOBS_DIR: join(root, "jobs"),
      PI_ORACLE_DATA_DIR: join(root, "data"),
      PI_ORACLE_DRIVER_MODULE: hangingDriverPath,
      PI_ORACLE_AGENT_BROWSER_BIN: "/usr/bin/true",
    },
  });
  try {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && readJob(job2.id)?.phase !== "awaiting_response") {
      await sleep(15);
    }
    assert.equal(readJob(job2.id)?.phase, "awaiting_response", "worker never reached the driver");
    const cancelled = await cancelJob(job2.id);
    assert.equal(cancelled.status, "cancelled");
    assert.ok(cancelled.completedAt !== undefined && cancelled.completedAt.length > 0);
    assert.equal(readJob(job2.id)?.status, "cancelled");
    assert.equal(existsSync(getWorkerLockPath(dir2)), false);
    assert.throws(() => process.kill(spawned.pid, 0), { code: "ESRCH" });
  } finally {
    await cancelJob(job2.id);
  }
});

await test("detached worker appends fatal startup errors to its job log", async (t) => {
  const jobDir = await mkdtemp(join(tmpdir(), "oracle-worker-fatal-"));
  t.after(() => rm(jobDir, { recursive: true, force: true }));
  const logsDir = join(jobDir, "logs");
  const logPath = join(logsDir, "worker.log");
  await mkdir(logsDir);
  await writeFile(logPath, "existing log entry\n");

  const child = spawn(process.execPath, [WORKER_SCRIPT, jobDir], {
    detached: true,
    stdio: "ignore",
    signal: AbortSignal.timeout(5_000),
  });
  assert.deepEqual(await once(child, "exit"), [1, null]);
  assert.match(
    await readFile(logPath, "utf8"),
    /^existing log entry\n\[[^\]]+\] Fatal Oracle worker error: Error: No valid job\.json found in /,
  );
});

await test("worker finishes browser close before publishing terminal job.json status", async (t) => {
  await using cleanup = new AsyncDisposableStack();
  const root = await mkdtemp(join(tmpdir(), "oracle-worker-close-order-"));
  cleanup.defer(() => rm(root, { recursive: true, force: true }));
  setTestEnv(t, "PI_ORACLE_JOBS_DIR", join(root, "jobs"));
  setTestEnv(t, "PI_ORACLE_DATA_DIR", join(root, "data"));

  for (const scenario of ["complete", "driver_error", "close_error"] as const) {
    await t.test(scenario, async (subtest) => {
      const { job, jobDir } = await createJobRecord({
        provider: "chatgpt",
        tier: "instant",
        cwd: root,
        prompt: `close order ${scenario}`,
        config: DEFAULT_ORACLE_CONFIG,
      });

      const events: string[] = [];
      const jobJsonPath = getJobJsonPath(jobDir);
      const originalRename = fs.rename;
      subtest.after(() => {
        subtest.mock.restoreAll();
        syncBuiltinESMExports();
      });
      subtest.mock.method(
        fs,
        "rename",
        async (
          from: Parameters<typeof originalRename>[0],
          to: Parameters<typeof originalRename>[1],
        ) => {
          if (to === jobJsonPath) {
            const payload = parseRecord(await readFile(from, "utf8"));
            const status = payload["status"];
            if (status === "complete" || status === "failed" || status === "cancelled") {
              events.push(`terminal:${status}`);
            }
          }
          return originalRename(from, to);
        },
      );
      syncBuiltinESMExports();

      subtest.mock.method(BrowserSession.prototype, "close", async () => {
        events.push("close:start");
        assert.equal(
          readJob(job.id)?.status,
          "running",
          "job.json must still be running when browser close starts",
        );
        await sleep(15);
        assert.equal(
          readJob(job.id)?.status,
          "running",
          "job.json must remain non-terminal until browser close finishes",
        );
        if (scenario === "close_error") {
          events.push("close:throw");
          throw new Error("browser close exploded");
        }
        events.push("close:end");
      });

      const finalJob = await runWorkerJob(jobDir, {
        skipAuthStateCheck: true,
        driver: {
          async run() {
            if (scenario === "driver_error") {
              events.push("driver:throw");
              throw new Error("driver exploded");
            }
            events.push("driver:end");
            return { responseText: "ordered completion", artifacts: [] };
          },
        },
      });

      if (scenario === "complete") {
        assert.equal(finalJob.status, "complete");
        assert.deepEqual(events, ["driver:end", "close:start", "close:end", "terminal:complete"]);
      } else if (scenario === "driver_error") {
        assert.equal(finalJob.status, "failed");
        assert.deepEqual(events, ["driver:throw", "close:start", "close:end", "terminal:failed"]);
      } else {
        assert.equal(finalJob.status, "failed");
        assert.match(finalJob.error ?? "", /Failed to close the Oracle browser session/);
        assert.deepEqual(events, ["driver:end", "close:start", "close:throw", "terminal:failed"]);
      }
    });
  }
});

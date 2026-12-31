import assert from "node:assert/strict";
import fs, { utimes, writeFile, type FileChangeInfo } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";
import { DEFAULT_ORACLE_CONFIG } from "../../extensions/oracle/config.ts";
import {
  JobWatcher,
  acquireExclusiveProcessLock,
  createJobRecord,
  getJobJsonPath,
  getWorkerLockPath,
  releaseExclusiveProcessLock,
  writeJsonAtomic,
  type OracleJob,
} from "../../extensions/oracle/jobs.ts";
import { failedWatch, oracleDir, withDeadline } from "../support.ts";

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

function createQueuedJob(cwd: string, prompt: string) {
  return createJobRecord({
    provider: "chatgpt",
    cwd,
    prompt,
    config: DEFAULT_ORACLE_CONFIG,
  });
}

function completeJob(jobDir: string, job: OracleJob) {
  return writeJsonAtomic(getJobJsonPath(jobDir), {
    ...job,
    status: "complete",
    phase: "complete",
  } satisfies OracleJob);
}

function abortError(signal: AbortSignal | undefined): Error {
  return signal?.reason instanceof Error
    ? signal.reason
    : new DOMException("Aborted", "AbortError");
}

function createFakeWatch() {
  let pendingPull:
    | {
        resolve: (value: IteratorResult<FileChangeInfo<string>>) => void;
        reject: (reason: Error) => void;
      }
    | undefined;
  let waitForPull = Promise.withResolvers<undefined>();
  const queued: FileChangeInfo<string>[] = [];

  const watch = (
    _path: Parameters<typeof fs.watch>[0],
    options?: Parameters<typeof fs.watch>[1],
  ): NodeJS.AsyncIterator<FileChangeInfo<string>> => {
    const signal = typeof options === "object" ? options.signal : undefined;
    queued.length = 0;
    pendingPull = undefined;
    waitForPull = Promise.withResolvers<undefined>();
    const onAbort = () => {
      const pull = pendingPull;
      pendingPull = undefined;
      pull?.reject(abortError(signal));
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    return {
      [Symbol.asyncIterator]() {
        return this;
      },
      next() {
        if (signal?.aborted === true) {
          return Promise.reject(abortError(signal));
        }
        const nextEvent = queued.shift();
        if (nextEvent) {
          return Promise.resolve({ value: nextEvent, done: false });
        }
        return new Promise((resolve, reject) => {
          pendingPull = { resolve, reject };
          waitForPull.resolve(undefined);
        });
      },
      async return() {
        signal?.removeEventListener("abort", onAbort);
        const pull = pendingPull;
        pendingPull = undefined;
        pull?.resolve({ value: undefined, done: true });
        return { value: undefined, done: true };
      },
      async [Symbol.asyncDispose]() {
        await this.return?.();
      },
    };
  };

  return {
    watch,
    async emit(filename: string): Promise<void> {
      await withDeadline(waitForPull.promise, 10_000, () =>
        assert.fail(`watcher did not poll before ${filename}`),
      );
      waitForPull = Promise.withResolvers<undefined>();
      const pull = pendingPull;
      pendingPull = undefined;
      const event: FileChangeInfo<string> = { eventType: "rename", filename };
      if (pull) {
        pull.resolve({ value: event, done: false });
      } else {
        queued.push(event);
      }
    },
    waitForNextPull(message: string): Promise<undefined> {
      return withDeadline(waitForPull.promise, 10_000, () => assert.fail(message));
    },
  };
}

await test("JobWatcher catches atomic completion during the initial non-terminal state check", async (t) => {
  const root = await oracleDir(t, "oracle-watcher-arm-");
  const { job, jobDir } = await createQueuedJob(root, "watch arming");
  const delivered = Promise.withResolvers<OracleJob>();
  const idle = createIdleTracker();
  const watcher = new JobWatcher({
    onActiveCountChange: idle.onActiveCountChange,
    onJobTerminal: delivered.resolve,
  });
  await using cleanup = new AsyncDisposableStack();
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
  await completeJob(jobDir, job);
  completionWritten.resolve(undefined);

  await withDeadline(
    delivered.promise.then((current) => assert.equal(current.id, job.id)),
    10_000,
    () => assert.fail("completion missed by native watcher"),
  );
  await idle.waitUntilIdle(watcher);
  assert.equal(watcher.activeCount, 0);
});

await test("JobWatcher wakes on the first macOS watch event regardless of filename, then ignores unrelated filenames", async (t) => {
  const root = await oracleDir(t, "oracle-watcher-darwin-");
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  t.mock.property(process, "platform", "darwin");
  const fake = createFakeWatch();
  t.mock.method(fs, "watch", fake.watch);
  syncBuiltinESMExports();

  await t.test(
    "delivers completion when a missed job.json rename is followed by worker.lock",
    async (subtest) => {
      const { job, jobDir } = await createQueuedJob(root, "darwin missed rename");
      const delivered = Promise.withResolvers<OracleJob>();
      const idle = createIdleTracker();
      const watcher = new JobWatcher({
        livenessIntervalMs: 60_000,
        onActiveCountChange: idle.onActiveCountChange,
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
      await writeFile(
        getJobJsonPath(jobDir),
        JSON.stringify({ ...job, status: "complete", phase: "complete" }),
      );
      await fake.emit("worker.lock");

      const result = await withDeadline(delivered.promise, 10_000, () =>
        assert.fail("completion stalled after unrelated first macOS watch event"),
      );
      assert.equal(result.id, job.id);
      assert.equal(result.status, "complete");
      await idle.waitUntilIdle(watcher);
    },
  );

  await t.test(
    "ignores subsequent unrelated filenames after the first wakeup until job.json changes",
    async (subtest) => {
      const { job, jobDir } = await createQueuedJob(root, "darwin subsequent filter");
      const deliveredJobs: OracleJob[] = [];
      const delivered = Promise.withResolvers<OracleJob>();
      const watcher = new JobWatcher({
        livenessIntervalMs: 60_000,
        onJobTerminal: (current) => {
          deliveredJobs.push(current);
          delivered.resolve(current);
        },
        onError: delivered.reject,
      });
      subtest.after(() => watcher.dispose());

      watcher.track(job.id);
      await fake.emit("worker.lock");
      await fake.waitForNextPull("first macOS event did not advance to the main watch loop");

      await writeFile(
        getJobJsonPath(jobDir),
        JSON.stringify({ ...job, status: "complete", phase: "complete" }),
      );
      await fake.emit("worker.lock");
      await fake.waitForNextPull("subsequent unrelated filename was not ignored");
      assert.equal(deliveredJobs.length, 0);

      await fake.emit("job.json");
      const result = await withDeadline(delivered.promise, 10_000, () =>
        assert.fail("completion missed on subsequent job.json event"),
      );
      assert.equal(result.id, job.id);
    },
  );
});

await test("JobWatcher follows a live worker through an invalid record and atomic replacement", async (t) => {
  const root = await oracleDir(t, "oracle-watcher-invalid-");
  const { job, jobDir } = await createQueuedJob(root, "watch recovery");
  const lockPath = getWorkerLockPath(jobDir);
  const lock = await acquireExclusiveProcessLock(lockPath);
  assert.ok(lock);
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(() => releaseExclusiveProcessLock(lockPath, lock.nonce));

  const path = getJobJsonPath(jobDir);
  await writeFile(path, "{");
  await utimes(path, 1, 1);

  const delivered = Promise.withResolvers<OracleJob>();
  const watcher = new JobWatcher({
    onJobTerminal: delivered.resolve,
    onError: delivered.reject,
  });
  cleanup.defer(() => watcher.dispose());

  watcher.track(job.id);
  assert.equal(await watcher.checkJob(job.id), false);
  assert.equal(watcher.activeCount, 1);
  await completeJob(jobDir, job);
  const result = await withDeadline(delivered.promise, 10_000, () =>
    assert.fail("lost the replacement record"),
  );
  assert.equal(result.id, job.id);
  assert.equal(result.status, "complete");
});

await test("JobWatcher falls back to liveness polling after EMFILE and isolates per-job read errors", async (t) => {
  const root = await oracleDir(t, "oracle-watcher-emfile-");
  const [{ job: blockedJob, jobDir: blockedDir }, { job: healthyJob, jobDir: healthyDir }] =
    await Promise.all([
      createQueuedJob(root, "unreadable job"),
      createQueuedJob(root, "healthy job"),
    ]);

  const emfile = Object.assign(new Error("too many open files"), { code: "EMFILE" });
  const eacces = Object.assign(new Error("permission denied"), { code: "EACCES" });
  let blockLstat = true;
  const originalLstat = fs.lstat;
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  t.mock.method(fs, "watch", () => failedWatch(emfile));
  t.mock.method(fs, "lstat", async (...args: Parameters<typeof fs.lstat>) => {
    if (blockLstat && String(args[0]) === getJobJsonPath(blockedDir)) {
      throw eacces;
    }
    return originalLstat(...args);
  });
  syncBuiltinESMExports();

  await writeFile(getJobJsonPath(blockedDir), "{", "utf8");
  const errors: unknown[] = [];
  const healthyDelivered = Promise.withResolvers<OracleJob>();
  const blockedDelivered = Promise.withResolvers<OracleJob>();
  const idle = createIdleTracker();
  const watcher = new JobWatcher({
    livenessIntervalMs: 20,
    onActiveCountChange: idle.onActiveCountChange,
    onError: (err) => errors.push(err),
    onJobTerminal: (current) => {
      if (current.id === healthyJob.id) {
        healthyDelivered.resolve(current);
      } else if (current.id === blockedJob.id) {
        blockedDelivered.resolve(current);
      }
    },
  });
  cleanup.defer(() => watcher.dispose());

  watcher.track(blockedJob.id);
  watcher.track(healthyJob.id);
  await completeJob(healthyDir, healthyJob);

  const healthy = await withDeadline(healthyDelivered.promise, 10_000, () =>
    assert.fail("healthy job completion blocked after EMFILE / sibling EACCES"),
  );
  assert.equal(healthy.id, healthyJob.id);
  assert.ok(errors.includes(emfile), "EMFILE error was reported to onError");
  assert.ok(errors.includes(eacces), "per-job EACCES error was reported to onError");
  assert.equal(
    watcher.activeCount,
    1,
    "unreadable job stays tracked while healthy job was delivered",
  );

  await completeJob(blockedDir, blockedJob);
  blockLstat = false;
  const recovered = await withDeadline(blockedDelivered.promise, 10_000, () =>
    assert.fail("previously unreadable job did not deliver after recovery"),
  );
  assert.equal(recovered.id, blockedJob.id);
  await idle.waitUntilIdle(watcher);
  assert.equal(watcher.activeCount, 0);
});

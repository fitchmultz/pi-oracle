import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import nativeFs from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import test, { type TestContext } from "node:test";
import timers from "node:timers/promises";
import { DEFAULT_ORACLE_CONFIG } from "../../extensions/oracle/config.ts";
import {
  acquireExclusiveProcessLock,
  createJobRecord,
  getAdmissionLockPath,
  getCancelMarkerPath,
  getJobJsonPath,
  getProcessIdentity,
  readJob,
  releaseExclusiveProcessLock,
  writeJsonAtomic,
} from "../../extensions/oracle/jobs.ts";
import { runWorkerJob } from "../../extensions/oracle/worker.ts";
import { oracleDir, parseRecord } from "../support.ts";

async function capacityFixture(t: TestContext, maxConcurrentJobs: number) {
  const root = await oracleDir(t, "oracle-capacity-");
  return {
    cwd: root,
    provider: "chatgpt" as const,
    prompt: "Worker capacity",
    config: {
      ...DEFAULT_ORACLE_CONFIG,
      browser: { ...DEFAULT_ORACLE_CONFIG.browser, maxConcurrentJobs },
    },
  };
}

function monitorCapacity(t: TestContext) {
  const waiting = Promise.withResolvers<undefined>();
  const events = new EventEmitter();
  const watcher = Object.assign(events, { close: () => events.emit("close") });
  t.mock.method(nativeFs, "watch", () => {
    waiting.resolve(undefined);
    return watcher;
  });
  syncBuiltinESMExports();
  return { waiting: waiting.promise, changed: () => watcher.emit("change", "rename", "job.json") };
}

for (const watcherFailure of ["open", "event"] as const) {
  await test(`a queued worker resumes via polling after its capacity watcher fails on ${watcherFailure}`, async (t) => {
    const { jobDir } = await createJobRecord(await capacityFixture(t, 1));
    const path = getAdmissionLockPath();
    const held = await acquireExclusiveProcessLock(path);
    assert.ok(held);
    const watcher = new EventEmitter();
    let closed = false;
    t.mock.method(nativeFs, "watch", () => {
      const error = new Error("ENOSPC");
      if (watcherFailure === "open") {
        throw error;
      }
      queueMicrotask(() => watcher.emit("error", error));
      return Object.assign(watcher, {
        close() {
          closed = true;
        },
      });
    });
    t.mock.method(timers, "setTimeout", async () => {
      await releaseExclusiveProcessLock(path, held.nonce);
    });
    syncBuiltinESMExports();
    try {
      const completed = await runWorkerJob(jobDir, {
        skipAuthStateCheck: true,
        driver: { run: async () => ({ responseText: "Done", artifacts: [] }) },
      });
      assert.equal(completed.status, "complete", completed.error);
      assert.equal(nativeFs.existsSync(path), false, "fallback polling must release the blocker");
      if (watcherFailure === "event") {
        assert.equal(closed, true);
      }
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  });
}

await test("a queued follow-up does not reserve a slot while its conversation is busy", async (t) => {
  const input = await capacityFixture(t, 2);
  const chatUrl = "https://chatgpt.com/c/same-conversation";
  const active = await createJobRecord({ ...input, id: "aaaa-active", chatUrl });
  const followUp = await createJobRecord({ ...input, id: "bbbb-follow-up", chatUrl });
  const independent = await createJobRecord({ ...input, id: "cccc-independent" });
  const owner = await getProcessIdentity(process.pid);
  assert.equal(owner.status, "verified");
  const identity = { workerPid: process.pid, workerStartToken: owner.token };
  await writeJsonAtomic(getJobJsonPath(active.jobDir), {
    ...active.job,
    ...identity,
    status: "running",
    phase: "awaiting_response",
  });
  await writeJsonAtomic(getJobJsonPath(followUp.jobDir), { ...followUp.job, ...identity });

  const capacity = monitorCapacity(t);
  const running = runWorkerJob(independent.jobDir, {
    skipAuthStateCheck: true,
    driver: { run: async () => ({ responseText: "Unrelated job ran", artifacts: [] }) },
  });
  try {
    const result = await Promise.race([
      running,
      capacity.waiting.then(() =>
        assert.fail("the unrelated worker was queued behind the busy conversation"),
      ),
    ]);
    assert.equal(result.status, "complete", result.error);
  } finally {
    await fs.writeFile(getCancelMarkerPath(independent.jobDir), "");
    capacity.changed();
    await Promise.allSettled([running]);
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

await test("two workers cannot claim the last slot before the first one publishes running", async (t) => {
  const input = await capacityFixture(t, 1);
  const contender = await createJobRecord({ ...input, id: "aaaa-contender" });
  const incumbent = await createJobRecord({ ...input, id: "bbbb-incumbent" });
  // A delayed launch no longer reserves queue priority until it publishes its PID.
  await writeJsonAtomic(getJobJsonPath(contender.jobDir), {
    ...contender.job,
    createdAt: new Date(0).toISOString(),
  });
  const beforePublish = Promise.withResolvers<undefined>();
  const publish = Promise.withResolvers<undefined>();
  const incumbentEntered = Promise.withResolvers<undefined>();
  const finishIncumbent = Promise.withResolvers<undefined>();
  const rename = fs.rename;
  t.mock.method(fs, "rename", async (...args: Parameters<typeof rename>) => {
    const [from, to] = args;
    if (
      to === getJobJsonPath(incumbent.jobDir) &&
      parseRecord(await fs.readFile(from, "utf8"))["status"] === "running"
    ) {
      beforePublish.resolve(undefined);
      await publish.promise;
    }
    return rename(...args);
  });
  const capacity = monitorCapacity(t);
  const first = runWorkerJob(incumbent.jobDir, {
    skipAuthStateCheck: true,
    driver: {
      async run() {
        incumbentEntered.resolve(undefined);
        await finishIncumbent.promise;
        return { responseText: "First", artifacts: [] };
      },
    },
  });
  let second: typeof first | undefined;
  let incumbentFinished = false;
  try {
    await Promise.race([
      beforePublish.promise,
      first.then(() => assert.fail("the incumbent did not reach publication")),
    ]);
    second = runWorkerJob(contender.jobDir, {
      skipAuthStateCheck: true,
      driver: {
        async run() {
          assert.equal(incumbentFinished, true, "the contender started while the slot was held");
          return { responseText: "Second", artifacts: [] };
        },
      },
    });
    await Promise.race([
      capacity.waiting,
      second.then(() => assert.fail("the contender did not wait for the occupied slot")),
    ]);
    assert.equal(readJob(contender.job.id)?.status, "queued");
    publish.resolve(undefined);
    await Promise.race([
      incumbentEntered.promise,
      first.then(() => assert.fail("the incumbent did not reach its driver")),
    ]);
    assert.equal(readJob(contender.job.id)?.status, "queued");
    incumbentFinished = true;
    finishIncumbent.resolve(undefined);
    const firstResult = await first;
    capacity.changed();
    assert.equal(firstResult.status, "complete", firstResult.error);
    const secondResult = await second;
    assert.equal(secondResult.status, "complete", secondResult.error);
  } finally {
    publish.resolve(undefined);
    finishIncumbent.resolve(undefined);
    if (second !== undefined) {
      await fs.writeFile(getCancelMarkerPath(contender.jobDir), "");
      capacity.changed();
    }
    await Promise.allSettled([first, second]);
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

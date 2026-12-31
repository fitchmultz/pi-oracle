import assert from "node:assert/strict";
import childProcess, { type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { DEFAULT_ORACLE_CONFIG, getOracleStatePath } from "../../extensions/oracle/config.ts";
import {
  cancelJob,
  createJobRecord,
  getJobJsonPath,
  getWorkerLockPath,
  isTrackedProcessAlive,
  readJob,
  spawnDetachedWorker,
} from "../../extensions/oracle/jobs.ts";
import { oracleDir, testDir } from "../support.ts";

const WORKER_SCRIPT = fileURLToPath(new URL("../../extensions/oracle/worker.ts", import.meta.url));

for (const scenario of ["complete", "cancel"] as const) {
  await test(`a real detached worker ${scenario === "complete" ? "survives a stalled launch record" : "exits and releases its lock before cancellation returns"}`, async (t) => {
    const root = await oracleDir(t, "oracle-worker-process-");
    const { job, jobDir } = await createJobRecord({
      provider: "chatgpt",
      cwd: root,
      prompt: "Detached worker lifecycle",
      config: DEFAULT_ORACLE_CONFIG,
    });
    const statePath = getOracleStatePath("chatgpt");
    await fs.mkdir(dirname(statePath), { recursive: true });
    await fs.writeFile(statePath, '{"cookies":[]}');
    const driver = join(root, "driver.mjs");
    await fs.writeFile(
      driver,
      `
      import { setTimeout as sleep } from "node:timers/promises";
      export async function run({ onPhase, signal }) {
        if (${scenario === "cancel"}) {
          await onPhase("awaiting_response");
          await sleep(15_000, undefined, { signal });
        }
        return { responseText: "Finished", artifacts: [] };
      }
      `,
    );

    const beforePublish = Promise.withResolvers<undefined>();
    const publish = Promise.withResolvers<undefined>();
    if (scenario === "complete") {
      const rename = fs.rename;
      t.mock.method(fs, "rename", async (...args: Parameters<typeof rename>) => {
        if (args[1] === getJobJsonPath(jobDir)) {
          beforePublish.resolve(undefined);
          await publish.promise;
        }
        return rename(...args);
      });
      syncBuiltinESMExports();
    }
    const spawn = childProcess.spawn;
    let child: ChildProcess | undefined;
    let exited: Promise<unknown[]> | undefined;
    t.mock.method(childProcess, "spawn", (...args: Parameters<typeof spawn>) => {
      child = spawn(...args);
      exited = once(child, "exit");
      return child;
    });

    const launching = spawnDetachedWorker(WORKER_SCRIPT, jobDir, {
      env: { PI_ORACLE_DRIVER_MODULE: driver },
    });
    try {
      if (scenario === "complete") {
        await Promise.race([
          beforePublish.promise,
          launching.then(() => assert.fail("the launcher did not reach identity publication")),
        ]);
        await sleep(200);
        const queued = readJob(job.id);
        assert.equal(queued?.status, "queued");
        assert.equal(queued.workerPid, undefined, "the child must wait for published identity");
        publish.resolve(undefined);
      }
      const launched = await launching;
      child?.ref();
      if (scenario === "cancel") {
        const deadline = Date.now() + 5_000;
        while (readJob(job.id)?.phase !== "awaiting_response" && Date.now() < deadline) {
          await sleep(15);
        }
        assert.partialDeepStrictEqual(readJob(job.id), {
          phase: "awaiting_response",
          workerPid: launched.pid,
          workerStartToken: launched.startToken,
          workerNonce: launched.nonce,
        });
        assert.equal(await isTrackedProcessAlive(launched.pid, launched.startToken), true);
        const cancelled = await cancelJob(job.id);
        assert.equal(cancelled.status, "cancelled");
        assert.throws(() => process.kill(launched.pid, 0), { code: "ESRCH" });
        assert.deepEqual(readJob(job.id), cancelled);
        assert.equal(existsSync(job.responsePath), false);
      } else {
        assert.deepEqual(await exited, [0, null]);
        assert.equal(readJob(job.id)?.status, "complete");
        assert.equal((await fs.readFile(job.responsePath, "utf8")).trim(), "Finished");
      }
      assert.equal(existsSync(getWorkerLockPath(jobDir)), false);
    } finally {
      publish.resolve(undefined);
      if (child?.exitCode === null && child.signalCode === null) {
        child.ref();
        child.kill("SIGKILL");
      }
      await Promise.allSettled([launching, exited]);
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  });
}

await test("the detached worker preserves prior logs and reports a fatal startup failure", async (t) => {
  const jobDir = await testDir(t, "oracle-worker-fatal-");
  const logPath = join(jobDir, "logs", "worker.log");
  await fs.mkdir(dirname(logPath));
  await fs.writeFile(logPath, "Existing log entry\n");

  const child = childProcess.spawn(process.execPath, [WORKER_SCRIPT, jobDir], {
    detached: true,
    stdio: "ignore",
    signal: AbortSignal.timeout(5_000),
  });
  assert.deepEqual(await once(child, "close"), [1, null]);
  const log = await fs.readFile(logPath, "utf8");
  assert.ok(log.startsWith("Existing log entry\n"));
  assert.match(log, /Fatal Oracle worker error:[\s\S]*No valid job\.json found/);
});

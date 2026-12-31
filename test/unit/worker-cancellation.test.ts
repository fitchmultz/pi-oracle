import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import timers from "node:timers/promises";
import { BrowserSession } from "../../extensions/oracle/browser.ts";
import { DEFAULT_ORACLE_CONFIG } from "../../extensions/oracle/config.ts";
import {
  cancelJob,
  createJobRecord,
  getCancelMarkerPath,
  getJobJsonPath,
  getWorkerLockPath,
  readJob,
  writeJsonAtomic,
} from "../../extensions/oracle/jobs.ts";
import { runWorkerJob } from "../../extensions/oracle/worker.ts";
import { failedWatch, mockStartTokenQuery, oracleDir, withDeadline } from "../support.ts";

async function cancellationJob(t: TestContext) {
  const root = await oracleDir(t, "oracle-cancel-");
  const archivePath = join(root, "context.tar.zst");
  await writeFile(archivePath, "archive");
  const record = await createJobRecord({
    provider: "chatgpt",
    cwd: root,
    prompt: "Worker cancellation",
    config: DEFAULT_ORACLE_CONFIG,
    archivePath,
  });
  return { ...record, archivePath };
}

for (const nativeWatch of [true, false]) {
  await test(`the cancel marker aborts the driver and cleans up ${nativeWatch ? "with" : "without"} a working directory watcher`, async (t) => {
    const { job, jobDir, archivePath } = await cancellationJob(t);
    let observedAbort = false;
    let closed = false;
    t.mock.method(BrowserSession.prototype, "close", async () => {
      closed = true;
    });
    const worker = await runWorkerJob(jobDir, {
      skipAuthStateCheck: true,
      ...(nativeWatch ? {} : { watchDirectory: () => failedWatch(new Error("ENOSPC")) }),
      driver: {
        async run({ signal }) {
          assert.equal(readJob(job.id)?.status, "running");
          assert.equal(signal.aborted, false);
          const aborted = once(signal, "abort");
          await writeFile(getCancelMarkerPath(jobDir), "");
          await withDeadline(aborted, 2_000, () => assert.fail("the driver never received abort"));
          observedAbort = true;
          return { responseText: "Cancelled response must not be saved", artifacts: [] };
        },
      },
    });
    assert.equal(observedAbort, true);
    assert.equal(worker.status, "cancelled", worker.error);
    assert.equal(readJob(job.id)?.status, worker.status);
    assert.equal(existsSync(job.responsePath), false);
    assert.equal(existsSync(archivePath), false);
    assert.equal(closed, true);
    assert.equal(existsSync(getWorkerLockPath(jobDir)), false);
  });
}

for (const outcome of ["graceful exit", "force kill", "reused PID"] as const) {
  await test(`Windows cancellation safely handles ${outcome}`, async (t) => {
    const { job, jobDir, archivePath } = await cancellationJob(t);
    const pid = 987_654;
    const ticks = "639000000000000002";
    let ownerTicks = ticks;
    let alive = true;
    let graceElapsed = false;
    const signals: (string | number | undefined)[] = [];
    mockStartTokenQuery(t, "win32", async (_options, args) =>
      args.at(-1)?.includes(`Get-Process -Id ${process.pid} `) === true
        ? "639000000000000004"
        : ownerTicks,
    );
    await writeJsonAtomic(getJobJsonPath(jobDir), {
      ...job,
      status: "running",
      phase: "awaiting_response",
      workerPid: pid,
      workerStartToken: `win32:${ticks}`,
    });

    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const kill = process.kill.bind(process);
    t.mock.method(process, "kill", (target: number, signal?: string | number) => {
      if (target !== pid) {
        return kill(target, signal);
      }
      if (signal === 0) {
        if (!alive) {
          throw Object.assign(new Error("No such process"), { code: "ESRCH" });
        }
      } else {
        signals.push(signal);
        alive = false;
      }
      return true;
    });
    t.mock.method(timers, "setTimeout", async () => {
      assert.equal(existsSync(getCancelMarkerPath(jobDir)), true);
      if (!graceElapsed) {
        assert.deepEqual(signals, [], "Windows must let the marker trigger worker shutdown");
        graceElapsed = true;
        now += 10_000;
        if (outcome === "graceful exit") {
          alive = false;
        }
        if (outcome === "reused PID") {
          ownerTicks = "639000000000000003";
        }
      }
    });
    syncBuiltinESMExports();

    const cancelled = await cancelJob(job.id);
    assert.equal(cancelled.status, "cancelled");
    assert.equal(graceElapsed, true);
    assert.deepEqual(signals, outcome === "force kill" ? ["SIGKILL"] : []);
    assert.equal(alive, outcome === "reused PID");
    assert.equal(existsSync(archivePath), false);
  });
}

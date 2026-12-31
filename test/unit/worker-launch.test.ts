import assert from "node:assert/strict";
import childProcess, { type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { DEFAULT_ORACLE_CONFIG } from "../../extensions/oracle/config.ts";
import {
  createJobRecord,
  getJobJsonPath,
  readJob,
  spawnDetachedWorker,
} from "../../extensions/oracle/jobs.ts";
import { mockStartTokenQuery, oracleDir, parseRecord } from "../support.ts";

for (const outcome of ["retry", "unavailable", "abort"] as const) {
  await test(`Windows worker launch handles ${outcome} during identity lookup`, async (t) => {
    const root = await oracleDir(t, "oracle-launch-");
    const { job, jobDir } = await createJobRecord({
      provider: "chatgpt",
      cwd: root,
      prompt: "Worker launch",
      config: DEFAULT_ORACLE_CONFIG,
    });
    const initial = await readFile(getJobJsonPath(jobDir), "utf8");
    const worker = join(root, "worker.mjs");
    const started = join(jobDir, "started");
    await writeFile(
      worker,
      `
      import { readFileSync, writeFileSync } from "node:fs";
      import { join } from "node:path";
      process.once("message", message => {
        if (message === "start") {
          writeFileSync(join(process.argv[2], "started"), readFileSync(join(process.argv[2], "job.json")));
        }
        process.exit();
      });
      process.once("disconnect", () => process.exit(2));
      `,
    );

    const controller = new AbortController();
    const checkingIdentity = Promise.withResolvers<undefined>();
    const finishQuery = Promise.withResolvers<string>();
    const ticks = "639000000000000001";
    let transientFailure = outcome === "retry";
    let publishedDuringLookup = false;
    mockStartTokenQuery(t, "win32", async (_options, args) => {
      if (args.at(-1)?.includes(`Get-Process -Id ${process.pid} `) === true) {
        return ticks;
      }
      publishedDuringLookup ||= readJob(job.id)?.workerPid !== undefined;
      checkingIdentity.resolve(undefined);
      if (outcome === "abort") {
        return finishQuery.promise;
      }
      if (outcome === "unavailable" || transientFailure) {
        transientFailure = false;
        throw new Error("creation-time query failed");
      }
      return `${ticks}\r\n`;
    });
    const spawn = childProcess.spawn;
    let child: ChildProcess | undefined;
    let exited: Promise<unknown[]> | undefined;
    t.mock.method(childProcess, "spawn", (...args: Parameters<typeof spawn>) => {
      child = spawn(...args);
      exited = once(child, "exit");
      return child;
    });

    const launching = spawnDetachedWorker(worker, jobDir, {
      signal: controller.signal,
      identityRetryMs: 5,
    });
    try {
      if (outcome === "retry") {
        const launched = await launching;
        child?.ref();
        assert.deepEqual(await exited, [0, null]);
        assert.equal(launched.startToken, `win32:${ticks}`);
        assert.partialDeepStrictEqual(parseRecord(await readFile(started, "utf8")), {
          workerPid: launched.pid,
          workerStartToken: launched.startToken,
          workerNonce: launched.nonce,
        });
      } else {
        if (outcome === "abort") {
          await Promise.race([
            checkingIdentity.promise,
            launching.then(() => assert.fail("the launcher did not wait for identity")),
          ]);
          controller.abort();
          finishQuery.resolve(ticks);
        }
        await assert.rejects(
          launching,
          outcome === "abort"
            ? { name: "AbortError" }
            : /Could not establish Oracle worker process identity/,
        );
        assert.deepEqual(await exited, [null, "SIGKILL"]);
        assert.equal(existsSync(started), false);
        assert.equal(await readFile(getJobJsonPath(jobDir), "utf8"), initial);
      }
      assert.equal(publishedDuringLookup, false);
      assert.equal(child?.connected, false);
    } finally {
      finishQuery.resolve(ticks);
      if (child?.exitCode === null && child.signalCode === null) {
        child.ref();
        child.kill("SIGKILL");
      }
      await Promise.allSettled([launching, exited]);
    }
  });
}

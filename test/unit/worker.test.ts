import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { BrowserSession } from "../../extensions/oracle/browser.ts";
import { DEFAULT_ORACLE_CONFIG } from "../../extensions/oracle/config.ts";
import {
  createJobRecord,
  getAdmissionLockPath,
  getCancelMarkerPath,
  getJobJsonPath,
  getWorkerLockPath,
  readJob,
} from "../../extensions/oracle/jobs.ts";
import { runWorkerJob } from "../../extensions/oracle/worker.ts";
import { oracleDir, withDeadline } from "../support.ts";

async function workerJob(t: TestContext, archive = false) {
  const root = await oracleDir(t, "oracle-worker-");
  const archivePath = archive ? join(root, "context.tar.zst") : undefined;
  if (archivePath !== undefined) {
    await writeFile(archivePath, "archive");
  }
  return createJobRecord({
    provider: "chatgpt",
    cwd: root,
    prompt: "Worker lifecycle",
    config: DEFAULT_ORACLE_CONFIG,
    archivePath,
  });
}

await test("a duplicate worker cannot run or replace the active worker's result", async (t) => {
  const { job, jobDir } = await workerJob(t, true);
  const entered = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  const primary = runWorkerJob(jobDir, {
    skipAuthStateCheck: true,
    driver: {
      async run(ctx) {
        entered.resolve(undefined);
        await release.promise;
        await ctx.onArchiveUploaded();
        await ctx.onConversation({ chatUrl: "https://chatgpt.com/c/abc-123" });
        return { responseText: "Primary worker answer.", artifacts: [] };
      },
    },
  });
  try {
    await Promise.race([
      entered.promise,
      primary.then(() => assert.fail("primary worker did not reach the driver")),
    ]);
    const active = readJob(job.id);
    assert.equal(active?.status, "running");
    const duplicate = await runWorkerJob(jobDir, {
      skipAuthStateCheck: true,
      driver: { run: async () => assert.fail("duplicate worker entered the driver") },
    });
    assert.deepEqual(duplicate, active);
    assert.deepEqual(readJob(job.id), active);

    release.resolve(undefined);
    const result = await primary;
    assert.partialDeepStrictEqual(result, {
      status: "complete",
      conversationId: "abc-123",
      archiveDeletedAfterUpload: true,
    });
    assert.equal(existsSync(job.archivePath ?? assert.fail("missing archive path")), false);
    assert.equal((await readFile(job.responsePath, "utf8")).trim(), "Primary worker answer.");
    assert.equal(existsSync(getWorkerLockPath(jobDir)), false);
  } finally {
    release.resolve(undefined);
    await Promise.allSettled([primary]);
  }
});

for (const lockKind of ["worker", "admission", "admission reclaim"] as const) {
  await test(`the worker preserves an unreadable ${lockKind} lock`, async (t) => {
    const { job, jobDir } = await workerJob(t);
    const workerLock = getWorkerLockPath(jobDir);
    const admissionLock = getAdmissionLockPath();
    let path = lockKind === "worker" ? workerLock : admissionLock;
    const staleOwner = JSON.stringify({ pid: process.pid, startToken: "stale", nonce: "owner" });
    if (lockKind === "admission reclaim") {
      path = `${admissionLock}.reclaim`;
      await writeFile(admissionLock, staleOwner);
    }
    // A directory causes a real read error even under root.
    const fixture = lockKind === "admission" ? join(path, "preserve") : path;
    if (fixture !== path) {
      await mkdir(path);
    }
    await writeFile(fixture, "{malformed-lock");

    const original = await readFile(getJobJsonPath(jobDir), "utf8");
    const running = runWorkerJob(jobDir, {
      skipAuthStateCheck: true,
      driver: { run: async () => assert.fail("worker ran despite the malformed lock") },
    });
    if (lockKind === "worker") {
      await assert.rejects(running, {
        message: `Oracle worker lock ${path} is unreadable or malformed.`,
      });
      assert.equal(await readFile(getJobJsonPath(jobDir), "utf8"), original);
    } else {
      try {
        const failed = await withDeadline(running, 5_000, () =>
          assert.fail(`worker did not report the malformed lock at ${path}`),
        );
        assert.equal(failed.startedAt, undefined);
        assert.partialDeepStrictEqual(readJob(job.id), {
          status: "failed",
          error: `Oracle admission lock ${path} is unreadable or malformed.`,
        });
        assert.equal(existsSync(workerLock), false);
        if (lockKind === "admission reclaim") {
          assert.equal(await readFile(admissionLock, "utf8"), staleOwner);
        }
      } finally {
        await writeFile(getCancelMarkerPath(jobDir), "");
        await Promise.allSettled([running]);
      }
    }
    assert.equal(await readFile(fixture, "utf8"), "{malformed-lock");
  });
}

for (const failure of ["none", "driver", "close"] as const) {
  await test(`browser teardown finishes before the ${failure === "none" ? "completed" : `${failure}-failed`} job is published`, async (t) => {
    const { job, jobDir } = await workerJob(t, failure !== "none");
    const closing = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    t.mock.method(BrowserSession.prototype, "close", async () => {
      closing.resolve(undefined);
      await release.promise;
      if (failure === "close") {
        throw new Error("browser close exploded");
      }
    });
    const running = runWorkerJob(jobDir, {
      skipAuthStateCheck: true,
      driver: {
        async run() {
          if (failure === "driver") {
            throw new Error("driver exploded");
          }
          return { responseText: "Answer", artifacts: [] };
        },
      },
    });
    try {
      await Promise.race([
        closing.promise,
        running.then(() => assert.fail("worker did not close the browser")),
      ]);
      assert.equal(await withDeadline(running, 100, () => undefined), undefined);
      assert.equal(readJob(job.id)?.status, "running");
      assert.equal(existsSync(getWorkerLockPath(jobDir)), true);
      release.resolve(undefined);
      const final = await running;
      assert.partialDeepStrictEqual(readJob(job.id), { status: final.status });
      assert.equal(existsSync(getWorkerLockPath(jobDir)), false);
      if (failure === "none") {
        assert.equal(final.status, "complete");
      } else {
        assert.equal(final.status, "failed");
        assert.match(
          final.error ?? "",
          failure === "driver" ? /driver exploded/ : /Failed to close the Oracle browser session/,
        );
        assert.equal(existsSync(job.archivePath ?? assert.fail("missing archive path")), false);
      }
    } finally {
      release.resolve(undefined);
      await Promise.allSettled([running]);
    }
  });
}

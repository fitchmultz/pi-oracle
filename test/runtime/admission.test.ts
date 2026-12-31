import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { DEFAULT_ORACLE_CONFIG } from "../../extensions/oracle/config.ts";
import {
  acquireExclusiveProcessLock,
  cancelJob,
  cleanJobDir,
  getAdmissionLockPath,
  releaseExclusiveProcessLock,
} from "../../extensions/oracle/jobs.ts";
import { seedJob } from "../job-fixture.ts";
import { verifiedStartToken, withDeadline } from "../support.ts";
import {
  createOracleSession,
  DEFAULT_MOCK_DRIVER,
  structuredOutput,
  submittedJobId,
  writeAuthState,
} from "./sdk-fixture.ts";

await test("enforces storage and queue admission limits while allowing zero-archive follow-ups", async (t) => {
  await using fx = await createOracleSession(t, "oracle-admission-limits-", {
    driverSource: DEFAULT_MOCK_DRIVER,
  });
  await writeAuthState("chatgpt");
  await writeAuthState("grok", []);
  const submit = fx.tool("oracle_submit");

  const { job: parent } = await seedJob({
    id: "parent-job",
    cwd: fx.workspace.projectDir,
    status: "complete",
    chatUrl: "https://chatgpt.com/c/admission-parent",
    responseText: "Done",
  });

  const selfToken = await verifiedStartToken(process.pid);

  await seedJob({
    cwd: fx.workspace.projectDir,
    prompt: "Heavy running job",
    status: "running",
    phase: "awaiting_response",
    archivePath: join(fx.workspace.root, "heavy.tar.zst"),
    archiveBytes: 2 * 512 * 1024 * 1024 + 1,
    workerPid: process.pid,
    workerStartToken: selfToken,
  });

  const storageFull = await submit.execute("storage-full", {
    prompt: "Grok job with files",
    files: ["README.md"],
    provider: "grok",
    mode: "auto",
  });
  assert.equal(storageFull.isError, true);
  assert.equal(structuredOutput(storageFull)["code"], "storage_full");

  const zeroArchiveFollowUp = await submit.execute("zero-archive-followup", {
    prompt: "Follow-up with no files",
    followUpJobId: parent.id,
  });
  assert.notEqual(zeroArchiveFollowUp.isError, true);
  const followUpId = submittedJobId(zeroArchiveFollowUp);
  await cancelJob(followUpId);
  await fx.waitForWorker(followUpId);
  await cleanJobDir(followUpId);

  for (let i = 0; i < DEFAULT_ORACLE_CONFIG.browser.maxConcurrentJobs; i += 1) {
    await seedJob({
      cwd: fx.workspace.projectDir,
      prompt: `Queued ${i}`,
      status: "queued",
      workerPid: process.pid,
      workerStartToken: selfToken,
    });
  }

  const queueFull = await submit.execute("queue-full", {
    prompt: "Overflow job",
    files: ["README.md"],
    provider: "chatgpt",
    tier: "instant",
  });
  assert.equal(queueFull.isError, true);
  assert.equal(structuredOutput(queueFull)["code"], "queue_full");
});

await test("admission lock wait aborts on caller signal, resumes once released, and fails explicitly when unreadable", async (t) => {
  await using fx = await createOracleSession(t, "oracle-admission-lock-", {
    driverSource: DEFAULT_MOCK_DRIVER,
  });
  await writeAuthState("chatgpt");
  const submit = fx.tool("oracle_submit");

  const { job: parent } = await seedJob({
    id: "lock-parent",
    cwd: fx.workspace.projectDir,
    status: "complete",
    chatUrl: "https://chatgpt.com/c/lock-parent",
    responseText: "Done",
  });

  const lockPath = getAdmissionLockPath();
  const heldLock = await acquireExclusiveProcessLock(lockPath);
  assert.ok(heldLock, "expected to acquire admission.lock for contention test");
  try {
    const abortWhileWaiting = new AbortController();
    const waitingSubmit = submit.execute(
      "lock-abort",
      { prompt: "Aborted while waiting for admission lock", followUpJobId: parent.id },
      abortWhileWaiting.signal,
    );
    try {
      assert.equal(
        await withDeadline<unknown>(waitingSubmit, 60, () => "still-waiting"),
        "still-waiting",
        "expected submission to remain pending while admission.lock is held",
      );
      abortWhileWaiting.abort();
      const aborted = await waitingSubmit;
      assert.equal(aborted.isError, true);
      assert.equal(structuredOutput(aborted)["code"], "aborted");
    } finally {
      abortWhileWaiting.abort();
      await Promise.allSettled([waitingSubmit]);
    }

    const reclaimPath = `${lockPath}.reclaim`;
    await writeFile(reclaimPath, "{not-valid-reclaim");
    const releaseAbort = new AbortController();
    const pendingSubmit = submit.execute(
      "lock-release",
      { prompt: "Proceeds once admission lock releases", followUpJobId: parent.id },
      releaseAbort.signal,
    );
    try {
      assert.equal(
        await withDeadline<unknown>(pendingSubmit, 60, () => "still-waiting"),
        "still-waiting",
        "expected submission to remain pending while admission.lock is held",
      );
      await releaseExclusiveProcessLock(lockPath, heldLock.nonce);
      const afterRelease = await pendingSubmit;
      assert.notEqual(afterRelease.isError, true);
      const resumedId = submittedJobId(afterRelease);
      await cancelJob(resumedId);
      await fx.waitForWorker(resumedId);
      await cleanJobDir(resumedId);
    } finally {
      releaseAbort.abort();
      await Promise.allSettled([pendingSubmit]);
      await rm(reclaimPath, { force: true });
    }
  } finally {
    await releaseExclusiveProcessLock(lockPath, heldLock.nonce);
  }

  await writeFile(lockPath, "{not-valid-json");
  try {
    const unreadable = await submit.execute("lock-unreadable", {
      prompt: "Should fail explicitly on unreadable admission lock",
      followUpJobId: parent.id,
    });
    assert.equal(unreadable.isError, true);
    const payload = structuredOutput(unreadable);
    assert.equal(payload["code"], "dispatch_failed");
    assert.match(String(payload["message"]), /unreadable or malformed/i);
    assert.equal(existsSync(lockPath), true, "unreadable lock must not be deleted");
  } finally {
    await rm(lockPath, { force: true });
  }
});

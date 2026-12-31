import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { DEFAULT_MAX_BYTES } from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";
import {
  getJobDir,
  getWorkerLockPath,
  isJobNotified,
  readJob,
} from "../../extensions/oracle/jobs.ts";
import { seedJob } from "../job-fixture.ts";
import {
  createOracleSession,
  DEFAULT_MOCK_DRIVER,
  structuredOutput,
  submittedJobId,
  writeAuthState,
} from "./sdk-fixture.ts";

await test("dispatches a job, reads prefix and UTF-8 bounded truncation, reports status, and rejects cancel after completion", async (t) => {
  await using fx = await createOracleSession(t, "oracle-lifecycle-", {
    driverSource: DEFAULT_MOCK_DRIVER,
  });
  await writeAuthState("chatgpt");
  const submit = fx.tool("oracle_submit");
  const readTool = fx.tool("oracle_read");
  const statusTool = fx.tool("oracle_status");
  const cancelTool = fx.tool("oracle_cancel");

  const dispatched = await submit.execute("dispatch", {
    prompt: "Review README",
    files: ["README.md"],
    provider: "chatgpt",
    tier: "instant",
  });
  assert.notEqual(dispatched.isError, true, JSON.stringify(dispatched.content));
  const jobId = submittedJobId(dispatched);
  fx.verifyOutput("oracle_submit", dispatched);
  assert.equal(readJob(jobId)?.tier, "instant");

  const completed = await fx.waitForWorker(jobId);
  assert.equal(completed.status, "complete");
  assert.equal(existsSync(getWorkerLockPath(getJobDir(jobId))), false);

  const readRes = await readTool.execute("read-prefix", { jobId: jobId.slice(0, 8) });
  assert.notEqual(readRes.isError, true);
  assert.equal(structuredOutput(readRes)["responseText"], "Extension test oracle reply.");
  fx.verifyOutput("oracle_read", readRes);
  fx.verifyOutput("oracle_status", await statusTool.execute("status-job", { jobId }));
  fx.verifyOutput("oracle_status", await statusTool.execute("status-list", {}));

  const { responsePath } = completed;
  assert.ok(responsePath.length > 0);
  for (const [label, unit, exactAscii] of [
    ["long-read", "😺", false],
    ["cjk-read", "漢", false],
    ["ascii-read", "aa", true],
  ] as const) {
    await writeFile(responsePath, `${unit.repeat(DEFAULT_MAX_BYTES)} End of ${label}.`);
    const res = await readTool.execute(label, { jobId });
    fx.verifyOutput("oracle_read", res);
    const payload = structuredOutput(res);
    assert.equal(payload["responseTruncated"], true);
    assert.equal(payload["responsePath"], responsePath);
    assert.ok(typeof payload["responseText"] === "string");
    assert.ok(payload["responseText"].endsWith("... [truncated]"));
    const byteLen = Buffer.byteLength(payload["responseText"], "utf8");
    if (exactAscii) {
      assert.equal(byteLen, DEFAULT_MAX_BYTES);
    } else {
      assert.ok(byteLen <= DEFAULT_MAX_BYTES);
    }
  }

  const cancelDone = await cancelTool.execute("cancel-done", { jobId: jobId.slice(0, 8) });
  const cancelPayload = structuredOutput(cancelDone);
  assert.equal(cancelPayload["cancelled"], false);
  assert.equal(cancelPayload["status"], "complete");
  fx.verifyOutput("oracle_cancel", cancelDone);
  const cancelText = cancelDone.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("\n");
  assert.doesNotMatch(cancelText, /\bCancelled\b/);
  assert.match(cancelText, /not cancellable.*already complete/i);
});

await test("oracle_status returns more than 20 jobs when given a higher explicit limit", async (t) => {
  await using fx = await createOracleSession(t, "oracle-status-limit-");
  const jobs = await Promise.all(
    Array.from({ length: 25 }, (_unused, i) =>
      seedJob({
        id: `job-${String(i).padStart(2, "0")}-0000-4000-8000-000000000000`,
        cwd: fx.workspace.projectDir,
        status: "complete",
        prompt: `Job ${i}`,
      }),
    ),
  );

  const statusRes = await fx.tool("oracle_status").execute("status-100", { limit: 100 });
  assert.notEqual(statusRes.isError, true);
  fx.verifyOutput("oracle_status", statusRes);
  const returnedJobs = structuredOutput(statusRes)["jobs"];
  assert.ok(Array.isArray(returnedJobs));
  assert.equal(returnedJobs.length, 25);
  const statusText = statusRes.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("\n");
  for (const { job } of jobs) {
    assert.ok(statusText.includes(job.id.slice(0, 8)), `expected ${job.id.slice(0, 8)}`);
  }
  assert.doesNotMatch(statusText, /older jobs/);
});

await test("blocks reading or cancelling jobs owned by another project", async (t) => {
  await using fx = await createOracleSession(t, "oracle-project-scope-");
  const otherProject = join(fx.workspace.root, "other-project");
  await mkdir(otherProject, { recursive: true });
  const otherArchive = join(fx.workspace.root, "other-queued.tar.zst");
  await writeFile(otherArchive, "dummy-archive");
  const { job: otherJob } = await seedJob({
    cwd: otherProject,
    prompt: "Other project job",
    archivePath: otherArchive,
    archiveBytes: 13,
  });

  const foreignRead = await fx.tool("oracle_read").execute("foreign-read", { jobId: otherJob.id });
  const foreignCancel = await fx
    .tool("oracle_cancel")
    .execute("foreign-cancel", { jobId: otherJob.id });
  assert.equal(foreignRead.isError, true);
  assert.equal(foreignCancel.isError, true);
  fx.verifyOutput("oracle_read", foreignRead);
  fx.verifyOutput("oracle_cancel", foreignCancel);
  assert.equal(existsSync(otherArchive), true);
  assert.equal(readJob(otherJob.id)?.status, "queued");
});

await test("reports structured ambiguity across tools and slash commands and marks owned /oracle-read as notified", async (t) => {
  await using fx = await createOracleSession(t, "oracle-ambiguous-");
  const preflight = fx.tool("oracle_preflight");
  const submit = fx.tool("oracle_submit");
  const statusTool = fx.tool("oracle_status");
  const readTool = fx.tool("oracle_read");
  const cancelTool = fx.tool("oracle_cancel");

  await seedJob({
    id: "abc-001",
    cwd: fx.workspace.projectDir,
    status: "complete",
    responseText: "Saved answer",
  });
  await seedJob({
    id: "abc-002",
    cwd: fx.workspace.projectDir,
    status: "complete",
    responseText: "Saved answer",
  });

  for (const [tool, args] of [
    [preflight, { followUpJobId: "abc" }],
    [submit, { prompt: "Follow up", followUpJobId: "abc" }],
    [statusTool, { jobId: "abc" }],
    [readTool, { jobId: "abc" }],
    [cancelTool, { jobId: "abc" }],
  ] as const) {
    const result = await tool.execute(`ambiguous-${tool.name}`, args);
    fx.verifyOutput(tool.name, result);
    assert.equal(result.isError, true);
    const payload = structuredOutput(result);
    assert.equal(payload["code"], "ambiguous_job_id");
    const { candidateJobIds, ...withoutCandidates } = payload;
    assert.ok(
      Array.isArray(candidateJobIds) &&
        candidateJobIds.every((id: unknown) => typeof id === "string"),
    );
    assert.deepEqual([...candidateJobIds].sort(), ["abc-001", "abc-002"]);
    const schema = fx.catalog.get(tool.name)?.outputSchema;
    assert.ok(schema && "anyOf" in schema && Array.isArray(schema.anyOf));
    assert.equal(Check(schema, withoutCandidates), false);
    assert.ok(schema.anyOf.every((branch: { type?: string }) => branch.type === "object"));
    if (tool === preflight) {
      assert.equal(payload["ready"], false);
    }
  }

  for (const command of ["status", "read", "cancel", "clean"]) {
    const previous = fx.commandOutputs().length;
    await fx.session.prompt(`/oracle-${command} abc`);
    const outputs = fx.commandOutputs().slice(previous);
    assert.equal(outputs.length, 1);
    assert.match(JSON.stringify(outputs[0]), /Ambiguous job prefix/);
  }

  const { jobDir } = await seedJob({
    id: "owned-run",
    cwd: fx.workspace.projectDir,
    sessionId: fx.session.sessionManager.getSessionId(),
    status: "complete",
    responseText: "Saved answer",
  });
  await fx.session.prompt("/oracle-read owned-run");
  assert.match(JSON.stringify(fx.commandOutputs().at(-1)), /Saved answer/);
  assert.equal(isJobNotified(jobDir), true);
});

import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import test from "node:test";
import { DEFAULT_ORACLE_CONFIG } from "../../extensions/oracle/config.ts";
import { createJobRecord, type OracleJob } from "../../extensions/oracle/job-store.ts";
import {
  formatStatusReport,
  formatWakeupContent,
  fullResponseText,
  terminalJobResult,
} from "../../extensions/oracle/results.ts";
import { setTestEnv, testDir } from "../support.ts";

await test("wakeups and reads distinguish missing and unreadable saved answers", async (t) => {
  const root = await testDir(t, "oracle-unreadable-");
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

await test("formatStatusReport enforces default 20-job cap and honors explicit higher limits", async (t) => {
  const root = await testDir(t, "oracle-status-format-");
  setTestEnv(t, "PI_ORACLE_DATA_DIR", root);

  const { job: template } = await createJobRecord({
    id: "job-00-0000-4000-8000-000000000000",
    provider: "chatgpt",
    tier: "instant",
    cwd: root,
    prompt: "Job 0",
    config: DEFAULT_ORACLE_CONFIG,
    agentDir: root,
  });
  const jobs: OracleJob[] = Array.from({ length: 25 }, (_unused, i) => ({
    ...template,
    id: `job-${String(i).padStart(2, "0")}-0000-4000-8000-000000000000`,
    status: "complete",
    phase: "complete",
  }));

  const defaultReport = formatStatusReport(root, jobs, DEFAULT_ORACLE_CONFIG);
  for (const job of jobs.slice(0, 20)) {
    assert.ok(defaultReport.includes(job.id.slice(0, 8)), `expected ${job.id.slice(0, 8)}`);
  }
  for (const job of jobs.slice(20)) {
    assert.ok(!defaultReport.includes(job.id.slice(0, 8)), `unexpected ${job.id.slice(0, 8)}`);
  }
  assert.match(defaultReport, /\.\.\.and 5 older jobs\./);

  const fullReport = formatStatusReport(root, jobs, DEFAULT_ORACLE_CONFIG, 100);
  for (const job of jobs) {
    assert.ok(fullReport.includes(job.id.slice(0, 8)), `expected ${job.id.slice(0, 8)}`);
  }
  assert.doesNotMatch(fullReport, /older jobs/);
});

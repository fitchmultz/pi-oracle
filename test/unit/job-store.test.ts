import assert from "node:assert/strict";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  getJobDir,
  getJobJsonPath,
  listJobs,
  normalizeConversationKey,
  readJobRecord,
  resolveJobByIdOrPrefix,
  writeJsonAtomic,
  writeTextAtomic,
} from "../../extensions/oracle/job-store.ts";
import { seedJob } from "../job-fixture.ts";
import { failPartialWrite, oracleDir, testDir } from "../support.ts";

await test("job IDs and prefixes cannot escape the jobs directory", async (t) => {
  const root = await oracleDir(t, "oracle-job-id-");
  const { job } = await seedJob({ id: "valid-id", provider: "grok", cwd: root, prompt: "test" });
  await writeJsonAtomic(getJobJsonPath(join(root, "outside")), job);

  for (const id of ["x/../../outside", "x/../oracle-valid-id", "x/y", "x\\y", "a..b"]) {
    assert.partialDeepStrictEqual(resolveJobByIdOrPrefix(id), { error: { code: "job_not_found" } });
    assert.throws(() => getJobDir(id), /invalid.*job/i);
  }
  assert.partialDeepStrictEqual(resolveJobByIdOrPrefix("valid"), { job: { id: job.id } });
});

await test("job lookup scopes by project cwd and normalizes provider conversation keys", async (t) => {
  assert.equal(normalizeConversationKey("https://chatgpt.com/c/abc-999?ref=1"), "abc-999");
  assert.equal(normalizeConversationKey("https://grok.com/c/xyz-123?rid=foo"), "xyz-123");
  assert.equal(normalizeConversationKey("https://grok.com/chat/grok-456"), "grok-456");
  assert.equal(normalizeConversationKey("https://grok.com/chat/grok-456", "grok-456"), "grok-456");
  assert.equal(normalizeConversationKey("https://grok.com/chat/grok-456/"), "grok-456");
  assert.equal(normalizeConversationKey(undefined, "bare-id-1"), "bare-id-1");

  const root = await oracleDir(t, "oracle-job-lookup-");
  const [{ job: jobA }] = await Promise.all([
    seedJob({
      id: "aaaa1111-0000-4000-8000-000000000001",
      provider: "chatgpt",
      tier: "pro",
      cwd: join(root, "proj-a"),
      sessionId: "sess-1",
      prompt: "Review architecture",
    }),
    seedJob({
      id: "bbbb2222-0000-4000-8000-000000000002",
      provider: "grok",
      mode: "expert",
      cwd: join(root, "proj-b"),
      sessionId: "sess-2",
      prompt: "Check edge cases",
    }),
  ]);

  assert.partialDeepStrictEqual(resolveJobByIdOrPrefix("aaaa11", { cwd: join(root, "proj-a") }), {
    job: { id: jobA.id },
  });
  assert.partialDeepStrictEqual(resolveJobByIdOrPrefix("bbbb22", { cwd: join(root, "proj-a") }), {
    error: { code: "job_not_found" },
  });
  assert.equal(listJobs({ includeAllProjects: true }).length, 2);
});

await test("readJobRecord rejects contradictory schema fields and malformed JSON", async (t) => {
  const root = await oracleDir(t, "oracle-job-record-");
  const [{ job: chatGptJob, jobDir: chatGptDir }, { job: grokJob, jobDir: grokDir }] =
    await Promise.all([
      seedJob({ provider: "chatgpt", tier: "pro", cwd: root, prompt: "valid chatgpt" }),
      seedJob({ provider: "grok", mode: "fast", cwd: root, prompt: "valid grok" }),
    ]);

  assert.equal(readJobRecord(chatGptDir).state, "ok");
  assert.equal(readJobRecord(grokDir).state, "ok");

  const invalidCases: ReadonlyArray<{
    name: string;
    dir: string;
    record: Record<string, unknown>;
  }> = [
    { name: "grok with chatgpt tier", dir: grokDir, record: { ...grokJob, tier: "pro" } },
    { name: "chatgpt with grok mode", dir: chatGptDir, record: { ...chatGptJob, mode: "fast" } },
    {
      name: "complete status with uploading phase",
      dir: chatGptDir,
      record: { ...chatGptJob, status: "complete", phase: "uploading" },
    },
    {
      name: "running status with queued phase",
      dir: chatGptDir,
      record: { ...chatGptJob, status: "running", phase: "queued" },
    },
    {
      name: "running status with complete phase",
      dir: chatGptDir,
      record: { ...chatGptJob, status: "running", phase: "complete" },
    },
    {
      name: "calendar-invalid ISO timestamp",
      dir: chatGptDir,
      record: { ...chatGptJob, createdAt: "2026-02-30T00:00:00.000Z" },
    },
    {
      name: "non-ISO timestamp",
      dir: chatGptDir,
      record: { ...chatGptJob, updatedAt: "not-a-timestamp" },
    },
  ];

  for (const scenario of invalidCases) {
    await writeFile(getJobJsonPath(scenario.dir), JSON.stringify(scenario.record));
    assert.deepEqual(
      readJobRecord(scenario.dir),
      { state: "invalid", reason: "missing or invalid job fields" },
      `expected rejection for ${scenario.name}`,
    );
  }

  await writeFile(getJobJsonPath(chatGptDir), "{");
  assert.deepEqual(readJobRecord(chatGptDir), { state: "invalid", reason: "invalid JSON" });
});

await test("atomic writes clean up temporary files when rename or partial write fails", async (t) => {
  const root = await testDir(t, "oracle-atomic-write-");
  const renameDir = join(root, "rename-fail");
  const targetDir = join(renameDir, "target");
  await mkdir(targetDir, { recursive: true });
  await assert.rejects(writeTextAtomic(targetDir, "new"), /EISDIR|EEXIST|EPERM/);
  assert.deepEqual(await readdir(renameDir), ["target"]);

  const partialDir = join(root, "partial-write");
  await mkdir(partialDir, { recursive: true });
  failPartialWrite(t);

  await assert.rejects(writeTextAtomic(join(partialDir, "target"), "new"), /disk full/);
  assert.deepEqual(await readdir(partialDir), []);
});

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import fs, { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxProvider, InMemoryCredentialStore, validateToolArguments } from "@earendil-works/pi-ai";
import { Check } from "typebox/value";
import {
  createAgentSession,
  DEFAULT_MAX_BYTES,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { DEFAULT_ORACLE_CONFIG, getOracleStatePath } from "../extensions/oracle/config.ts";
import { parseChatGptConversationTarget, resolveWorkerScriptPath } from "../extensions/oracle/index.ts";
import {
  cancelJob,
  cleanJobDir,
  createJobRecord,
  getJobJsonPath,
  getProcessIdentity,
  isJobNotified,
  listJobs,
  readJob,
  spawnDetachedWorker,
  writeJsonAtomic,
} from "../extensions/oracle/jobs.ts";

test("extension registers all 5 tools & 5 commands and executes preflight, submit, status, read, and cancel via Pi SDK", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-ext-int-"));
  const projectDir = join(root, "project");
  const agentDir = join(root, "agent");
  const dataDir = join(root, "oracle-data");
  const jobsDir = join(root, "jobs");
  await mkdir(projectDir, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await mkdir(join(dataDir, "state"), { recursive: true });
  await mkdir(jobsDir, { recursive: true });
  await writeFile(join(projectDir, "README.md"), "# Test Project\n");

  const mockDriverPath = join(root, "mock-driver.ts");
  await writeFile(
    mockDriverPath,
    `export async function run(ctx: any) {
      await ctx.onConversation({ chatUrl: "https://chatgpt.com/c/ext-test-1" });
      await ctx.onArchiveUploaded();
      return { responseText: "Extension test oracle reply.", chatUrl: "https://chatgpt.com/c/ext-test-1", artifacts: [] };
    }\n`,
  );

  const oldEnv = { ...process.env };
  Object.assign(process.env, {
    PI_CODING_AGENT_DIR: agentDir,
    PI_ORACLE_DATA_DIR: dataDir,
    PI_ORACLE_JOBS_DIR: jobsDir,
    PI_ORACLE_DRIVER_MODULE: mockDriverPath,
    PI_OFFLINE: "1",
  });
  t.after(async () => {
    for (const key of Object.keys(process.env)) {
      if (!(key in oldEnv)) delete process.env[key];
    }
    Object.assign(process.env, oldEnv);
    await rm(root, { recursive: true, force: true });
  });

  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
  const loader = new DefaultResourceLoader({
    cwd: projectDir,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noThemes: true,
    noContextFiles: true,
    additionalExtensionPaths: [fileURLToPath(new URL("../", import.meta.url))],
  });
  await loader.reload();
  assert.deepEqual(loader.getExtensions().errors, []);

  const ext = loader.getExtensions().extensions[0];
  assert.ok(ext);
  assert.deepEqual(Array.from(ext.tools.keys()).sort(), [
    "oracle_cancel",
    "oracle_preflight",
    "oracle_read",
    "oracle_status",
    "oracle_submit",
  ]);
  assert.deepEqual(Array.from(ext.commands.keys()).sort(), [
    "oracle-auth",
    "oracle-cancel",
    "oracle-clean",
    "oracle-read",
    "oracle-status",
  ]);

  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    modelsStorePath: join(agentDir, "models-store.json"),
    allowModelNetwork: false,
  });
  const faux = fauxProvider();
  faux.setResponses([fauxAssistantMessage("ok")]);
  modelRuntime.registerNativeProvider(faux.provider);

  const { session } = await createAgentSession({
    cwd: projectDir,
    agentDir,
    modelRuntime,
    resourceLoader: loader,
    model: faux.getModel(),
    settingsManager,
    sessionManager: SessionManager.inMemory(projectDir),
    noTools: "builtin",
  });

  try {
    await session.bindExtensions({ mode: "json" });
    const findTool = (name: string) => {
      const found = session.agent.state.tools.find((t) => t.name === name);
      assert.ok(found, `expected active tool ${name}`);
      return found;
    };
    const preflight = findTool("oracle_preflight");
    const submit = findTool("oracle_submit");
    const readTool = findTool("oracle_read");
    const cancelTool = findTool("oracle_cancel");
    const statusTool = findTool("oracle_status");
    const catalog = new Map(session.getAllTools().map((tool) => [tool.name, tool]));
    const validInputs: Record<string, Record<string, string | number>> = {
      oracle_preflight: { provider: "chatgpt" },
      oracle_submit: { prompt: "test", tier: "instant" },
      oracle_status: { limit: 2 },
      oracle_read: { jobId: "test" },
      oracle_cancel: { jobId: "test" },
    };
    for (const [name, args] of Object.entries(validInputs)) {
      const tool = catalog.get(name);
      assert.ok(tool?.outputSchema, `${name} should publish a schema`);
      assert.throws(
        () => validateToolArguments(tool, {
          type: "toolCall", id: name, name, arguments: { ...args, misspelled: true },
        }),
        /misspelled: unknown field/,
      );
    }
    const verifyOutput = (name: string, result: { structuredContent?: unknown }) => {
      const schema = catalog.get(name)?.outputSchema;
      assert.ok(schema);
      assert.ok(Check(schema, result.structuredContent), `${name}: ${JSON.stringify(result.structuredContent)}`);
    };


    // Unauthenticated preflight reports ready: false cleanly.
    const unauth = await preflight.execute("c1", { provider: "chatgpt" });
    assert.equal((unauth.structuredContent as { ready?: boolean }).ready, false);
    verifyOutput("oracle_preflight", unauth);

    // Unauthenticated submit returns isError: true.
    const unauthSubmit = await submit.execute("c2", { prompt: "hi", files: ["."], provider: "chatgpt" });
    assert.equal(unauthSubmit.isError, true);
    verifyOutput("oracle_submit", unauthSubmit);

    // Seed auth state, verify preflight ready: true, submit job, and wait for detached TS worker completion.
    await writeFile(getOracleStatePath("chatgpt"), JSON.stringify({ cookies: [{ name: "sid", value: "ok" }] }));
    await t.test("rejects Grok paired with a ChatGPT conversation", async () => {
      const target = { provider: "grok", chatGptConversationId: "conversation-1234" };
      const checked = await preflight.execute("grok-preflight", target);
      const submitted = await submit.execute("grok-submit", { ...target, prompt: "test" });
      const jobs = listJobs({ includeAllProjects: true });
      for (const job of jobs) {
        await cancelJob(job.id);
        await cleanJobDir(job.id);
      }
      assert.deepEqual([checked.isError, submitted.isError], [true, true]);
      assert.match(JSON.stringify(checked.structuredContent), /requires ChatGPT/i);
      assert.partialDeepStrictEqual(submitted.structuredContent, { code: "provider_mismatch" });
      assert.equal(jobs.length, 0);
    });
    await t.test("rejects Grok mode on a ChatGPT job", async () => {
      const result = await submit.execute("grok-mode", { provider: "chatgpt", mode: "fast", prompt: "test" });
      assert.partialDeepStrictEqual(result.structuredContent, { code: "provider_mismatch" });
    });
    await t.test("removes the job directory when the archive cannot be published", async (subtest) => {
      const before = (await readdir(jobsDir)).sort();
      const rename = fs.rename;
      let blocked = false;
      subtest.mock.method(fs, "rename", async (from: Parameters<typeof rename>[0], to: Parameters<typeof rename>[1]) => {
        if (!blocked && typeof to === "string" && to.endsWith(".tar.zst")) {
          blocked = true;
          await mkdir(to);
        }
        return rename(from, to);
      });
      syncBuiltinESMExports();
      try {
        const result = await submit.execute("archive-failure", { provider: "chatgpt", prompt: "test", files: ["README.md"] });
        assert.partialDeepStrictEqual(result.structuredContent, { code: "archive_failed" });
        assert.deepEqual((await readdir(jobsDir)).sort(), before);
      } finally {
        subtest.mock.restoreAll();
        syncBuiltinESMExports();
      }
    });
    await t.test("removes the job directory when Node cannot spawn the worker", async () => {
      const before = (await readdir(jobsDir)).sort();
      const originalNode = process.execPath;
      try {
        // An empty program name fails in Node's actual spawn boundary.
        process.execPath = "";
        const result = await submit.execute("launch-failure", {
          provider: "chatgpt", prompt: "test", files: ["README.md"],
        }).catch(() => undefined);
        const after = (await readdir(jobsDir)).sort();
        for (const dir of after.filter((path) => !before.includes(path))) {
          await rm(join(jobsDir, dir), { recursive: true, force: true });
        }
        assert.deepEqual(after, before);
        assert.ok(result);
        assert.partialDeepStrictEqual(result.structuredContent, { code: "dispatch_failed" });
      } finally {
        process.execPath = originalNode;
      }
    });
    const ready = await preflight.execute("c3", { provider: "chatgpt" });
    assert.equal((ready.structuredContent as { ready?: boolean }).ready, true);
    verifyOutput("oracle_preflight", ready);

    // Fresh jobs without files are rejected cleanly.
    const noFiles = await submit.execute("c3b", { prompt: "Review without files", provider: "chatgpt" });
    assert.equal(noFiles.isError, true);
    assert.equal((noFiles.structuredContent as { code?: string }).code, "files_required");

    // Arbitrary-host lookalike ChatGPT conversation URLs are rejected on both preflight and submit.
    const evilPreflight = await preflight.execute("c3c", {
      chatGptConversationId: "https://chatgpt.com.evil.example/c/abc12345",
    });
    assert.equal(evilPreflight.isError, true);
    const evilSubmit = await submit.execute("c3d", {
      prompt: "Exfil attempt",
      files: ["README.md"],
      chatGptConversationId: "https://chatgpt.com.evil.example/c/abc12345",
    });
    assert.equal(evilSubmit.isError, true);
    assert.equal((evilSubmit.structuredContent as { code?: string }).code, "invalid_conversation_id");

    // Aborted submit creates zero jobs and spawns zero workers.
    const abortedCtrl = new AbortController();
    abortedCtrl.abort();
    const abortedSubmit = await submit.execute(
      "c3e",
      { prompt: "Should abort", files: ["README.md"], provider: "chatgpt", tier: "instant" },
      abortedCtrl.signal,
    );
    assert.equal(abortedSubmit.isError, true);
    assert.equal((abortedSubmit.structuredContent as { code?: string }).code, "aborted");
    assert.equal(listJobs({ includeAllProjects: true }).length, 0);

    const dispatched = await submit.execute(
      "c4",
      { prompt: "Review README", files: ["README.md"], provider: "chatgpt", tier: "instant" },
    );
    assert.notEqual(dispatched.isError, true, JSON.stringify(dispatched.content));
    const jobId = (dispatched.structuredContent as { jobId: string }).jobId;
    assert.ok(jobId);
    verifyOutput("oracle_submit", dispatched);
    assert.equal(readJob(jobId)?.tier, "instant");

    for (let i = 0; i < 60; i += 1) {
      const current = readJob(jobId);
      if (current?.status === "complete" || current?.status === "failed") break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(readJob(jobId)?.status, "complete");

    const readRes = await readTool.execute("c5", { jobId: jobId.slice(0, 8) });
    assert.notEqual(readRes.isError, true);
    assert.equal((readRes.structuredContent as { responseText?: string }).responseText, "Extension test oracle reply.");
    verifyOutput("oracle_read", readRes);
    verifyOutput("oracle_status", await statusTool.execute("status-job", { jobId }));
    verifyOutput("oracle_status", await statusTool.execute("status-list", {}));

    const responsePath = readJob(jobId)?.responsePath;
    assert.ok(responsePath);
    const longReply = "😺".repeat(DEFAULT_MAX_BYTES) + " End of full reply.";
    await writeFile(responsePath, longReply);
    const longRead = await readTool.execute("long-read", { jobId });
    verifyOutput("oracle_read", longRead);
    const longPayload = longRead.structuredContent as { responseText: string; responseTruncated: boolean; responsePath: string };
    assert.ok(longPayload.responseTruncated);
    assert.equal(longPayload.responsePath, responsePath);
    assert.ok(longPayload.responseText.length > 0 && longReply.startsWith(longPayload.responseText.replace(/\.\.\. \[truncated\]$/, "")));
    assert.ok(Buffer.byteLength(longPayload.responseText) <= DEFAULT_MAX_BYTES);
    assert.ok(!longRead.content.some((part) => part.type === "text" && part.text.includes("End of full reply.")));
    assert.equal(await readFile(responsePath, "utf8"), longReply);

    const cjkReply = "漢".repeat(DEFAULT_MAX_BYTES) + " End of CJK reply.";
    await writeFile(responsePath, cjkReply);
    const cjkRead = await readTool.execute("cjk-read", { jobId });
    verifyOutput("oracle_read", cjkRead);
    const cjkPayload = cjkRead.structuredContent as { responseText: string; responseTruncated: boolean };
    assert.ok(cjkPayload.responseTruncated);
    assert.ok(cjkPayload.responseText.endsWith("... [truncated]"));
    assert.ok(Buffer.byteLength(cjkPayload.responseText, "utf8") <= DEFAULT_MAX_BYTES);

    const asciiReply = "a".repeat(DEFAULT_MAX_BYTES * 2) + " End of ASCII reply.";
    await writeFile(responsePath, asciiReply);
    const asciiRead = await readTool.execute("ascii-read", { jobId });
    verifyOutput("oracle_read", asciiRead);
    const asciiPayload = asciiRead.structuredContent as { responseText: string; responseTruncated: boolean };
    assert.ok(asciiPayload.responseTruncated);
    assert.ok(asciiPayload.responseText.endsWith("... [truncated]"));
    assert.equal(Buffer.byteLength(asciiPayload.responseText, "utf8"), DEFAULT_MAX_BYTES);

    // Cancelling an already-complete job reports not cancellable instead of claiming cancellation.
    const cancelDone = await cancelTool.execute("c6", { jobId: jobId.slice(0, 8) });
    assert.equal((cancelDone.structuredContent as { cancelled?: boolean }).cancelled, false);
    verifyOutput("oracle_cancel", cancelDone);
    assert.match(cancelDone.content[0]!.type === "text" ? cancelDone.content[0]!.text : "", /not cancellable/i);

    // Cross-project job IDs are fenced out of read/cancel by default.
    const otherProject = join(root, "other-project");
    await mkdir(otherProject, { recursive: true });
    const otherArchive = join(root, "other-queued.tar.zst");
    await writeFile(otherArchive, "dummy-archive");
    const { job: otherJob, jobDir: otherDir } = await createJobRecord({
      provider: "chatgpt",
      tier: "instant",
      cwd: otherProject,
      prompt: "Other project job",
      archivePath: otherArchive,
      archiveBytes: 13,
      config: DEFAULT_ORACLE_CONFIG,
    });
    const foreignRead = await readTool.execute("c7", { jobId: otherJob.id });
    assert.equal(foreignRead.isError, true);
    const foreignCancel = await cancelTool.execute("c8", { jobId: otherJob.id });
    assert.equal(foreignCancel.isError, true);
    verifyOutput("oracle_read", foreignRead);
    verifyOutput("oracle_cancel", foreignCancel);

    // Cancelling a queued job removes its retained un-uploaded archive immediately.
    assert.equal(existsSync(otherArchive), true);
    await cancelJob(otherJob.id);
    assert.equal(existsSync(otherArchive), false);

    // Queue admission rejects submissions once maxConcurrentJobs live queued jobs already exist.
    const self = await getProcessIdentity(process.pid);
    assert.equal(self.status, "verified");
    const selfToken = self.token;
    const { job: heavyRunning, jobDir: heavyDir } = await createJobRecord({
      provider: "chatgpt",
      tier: "instant",
      cwd: projectDir,
      prompt: "Heavy running job",
      archivePath: join(root, "heavy.tar.zst"),
      archiveBytes: 2 * 512 * 1024 * 1024 + 1,
      config: DEFAULT_ORACLE_CONFIG,
    });
    await writeJsonAtomic(getJobJsonPath(heavyDir), {
      ...heavyRunning,
      status: "running",
      workerPid: process.pid,
      workerStartToken: selfToken,
    });
    // File-attaching submission is blocked by global storage cap, but zero-archive follow-up is allowed.
    await writeFile(getOracleStatePath("grok"), JSON.stringify({ cookies: [] }));
    const storageFull = await submit.execute("c8b", {
      prompt: "Grok job with files",
      files: ["README.md"],
      provider: "grok",
      mode: "auto",
    });
    assert.equal(storageFull.isError, true);
    assert.equal((storageFull.structuredContent as { code?: string }).code, "storage_full");

    const zeroArchiveFollowUp = await submit.execute("c8c", {
      prompt: "Follow-up with no files",
      followUpJobId: jobId,
    });
    assert.notEqual(zeroArchiveFollowUp.isError, true);
    const followUpId = (zeroArchiveFollowUp.structuredContent as { jobId: string }).jobId;
    await cancelJob(followUpId).catch(() => undefined);

    for (let i = 0; i < DEFAULT_ORACLE_CONFIG.browser.maxConcurrentJobs; i += 1) {
      const { job: qJob, jobDir: qDir } = await createJobRecord({
        provider: "chatgpt",
        tier: "instant",
        cwd: projectDir,
        prompt: `Queued ${i}`,
        config: DEFAULT_ORACLE_CONFIG,
      });
      await writeJsonAtomic(getJobJsonPath(qDir), {
        ...qJob,
        status: "queued",
        workerPid: process.pid,
        workerStartToken: selfToken,
      });
    }
    const queueFull = await submit.execute("c9", {
      prompt: "Overflow job",
      files: ["README.md"],
      provider: "chatgpt",
      tier: "instant",
    });
    assert.equal(queueFull.isError, true);
    assert.equal((queueFull.structuredContent as { code?: string }).code, "queue_full");
    assert.ok(otherDir);

    const makeCompleted = async (id: string, sessionId?: string) => {
      const record = await createJobRecord({
        id, sessionId, provider: "chatgpt", cwd: projectDir, prompt: "Native command fixture", config: DEFAULT_ORACLE_CONFIG,
      });
      await writeFile(record.job.responsePath, "Saved answer");
      await writeJsonAtomic(getJobJsonPath(record.jobDir), { ...record.job, status: "complete", phase: "complete" });
      return record;
    };
    await makeCompleted("abc-001");
    await makeCompleted("abc-002");
    for (const [tool, args] of [
      [preflight, { followUpJobId: "abc" }],
      [submit, { prompt: "Follow up", followUpJobId: "abc" }],
      [statusTool, { jobId: "abc" }],
      [readTool, { jobId: "abc" }],
      [cancelTool, { jobId: "abc" }],
    ] as const) {
      await t.test(`${tool.name} returns structured ambiguity`, async () => {
        const result = await tool.execute("ambiguous-lookup", args);
        verifyOutput(tool.name, result);
        assert.equal(result.isError, true);
        const payload = result.structuredContent as { code: string; candidateJobIds: string[]; ready?: boolean };
        assert.equal(payload.code, "ambiguous_job_id");
        const { candidateJobIds, ...withoutCandidates } = payload;
        assert.deepEqual([...candidateJobIds].sort(), ["abc-001", "abc-002"]);
        const schema = catalog.get(tool.name)?.outputSchema;
        assert.ok(schema && "anyOf" in schema && Array.isArray(schema.anyOf));
        assert.equal(Check(schema, withoutCandidates), false);
        // Pi's compact codemode declarations require object branches at the top level.
        assert.ok(schema.anyOf.every((branch: { type?: string }) => branch.type === "object"));
        if (tool === preflight) assert.equal(payload.ready, false);
      });
    }
    const commandOutputs = () => session.sessionManager.getEntries().flatMap((entry) =>
      entry.type === "custom_message" && entry.customType === "oracle-command-output" ? [entry.content] : []);
    for (const command of ["status", "read", "cancel", "clean"]) {
      await t.test(`/oracle-${command} reports an ambiguous prefix`, async () => {
        const previous = commandOutputs().length;
        await session.prompt(`/oracle-${command} abc`);
        const outputs = commandOutputs().slice(previous);
        assert.equal(outputs.length, 1);
        assert.match(JSON.stringify(outputs[0]), /Ambiguous job prefix/);
      });
    }
    await t.test("/oracle-read marks a run owned by this session as read", async () => {
      const { jobDir } = await makeCompleted("owned-run", session.sessionManager.getSessionId());
      await session.prompt("/oracle-read owned-run");
      assert.match(JSON.stringify(commandOutputs().at(-1)), /Saved answer/);
      assert.equal(isJobNotified(jobDir), true);
    });
  } finally {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session.dispose();
  }
});

test("parseChatGptConversationTarget enforces allowlisted https origins and resolveWorkerScriptPath prefers source worker outside node_modules", () => {
  assert.deepEqual(parseChatGptConversationTarget("69e6a8a5-f574-83e7-b58a-74ba1f8fc50d"), {
    conversationId: "69e6a8a5-f574-83e7-b58a-74ba1f8fc50d",
    chatUrl: "https://chatgpt.com/c/69e6a8a5-f574-83e7-b58a-74ba1f8fc50d",
  });
  assert.deepEqual(parseChatGptConversationTarget("https://chatgpt.com/c/abc12345"), {
    conversationId: "abc12345",
    chatUrl: "https://chatgpt.com/c/abc12345",
  });
  assert.deepEqual(parseChatGptConversationTarget("https://chat.openai.com/c/abc12345"), {
    conversationId: "abc12345",
    chatUrl: "https://chatgpt.com/c/abc12345",
  });
  assert.equal(parseChatGptConversationTarget("https://chatgpt.com.evil.example/c/abc12345"), undefined);
  assert.equal(parseChatGptConversationTarget("http://chatgpt.com/c/abc12345"), undefined);
  assert.equal(parseChatGptConversationTarget("https://chatgpt.com/g/not-a-conversation"), undefined);

  // Source checkouts prefer live worker.ts even after worker.mjs is built; node_modules uses worker.mjs.
  assert.match(resolveWorkerScriptPath(), /worker\.ts$/);
});

test("bundled worker.mjs executes cleanly under node_modules via plain Node without TS type-stripping errors", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-nm-worker-"));
  const pkgWorkerDir = join(root, "node_modules", "pi-oracle", "extensions", "oracle");
  const jobsDir = join(root, "jobs");
  const dataDir = join(root, "data");
  await mkdir(pkgWorkerDir, { recursive: true });
  await mkdir(jobsDir, { recursive: true });
  await mkdir(join(dataDir, "state"), { recursive: true });

  const builtWorkerSrc = fileURLToPath(new URL("../extensions/oracle/worker.mjs", import.meta.url));
  const nmWorkerPath = join(pkgWorkerDir, "worker.mjs");
  await copyFile(builtWorkerSrc, nmWorkerPath);

  const mockDriverMjs = join(root, "mock-driver.mjs");
  await writeFile(
    mockDriverMjs,
    `export async function run(ctx) {
      await ctx.onConversation({ chatUrl: "https://grok.com/c/nm-test-1" });
      return { responseText: "Ran from node_modules worker.mjs!", chatUrl: "https://grok.com/c/nm-test-1", artifacts: [] };
    }\n`,
  );

  const oldEnv = { ...process.env };
  Object.assign(process.env, {
    PI_ORACLE_DATA_DIR: dataDir,
    PI_ORACLE_JOBS_DIR: jobsDir,
  });
  t.after(async () => {
    for (const key of Object.keys(process.env)) {
      if (!(key in oldEnv)) delete process.env[key];
    }
    Object.assign(process.env, oldEnv);
    await rm(root, { recursive: true, force: true });
  });

  // 1. Without auth state or override, bundled worker runs under node_modules and writes clean auth failure (not ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING).
  const { job: unauthJob, jobDir: unauthDir } = await createJobRecord({
    provider: "chatgpt",
    tier: "instant",
    cwd: root,
    prompt: "No auth check",
    config: DEFAULT_ORACLE_CONFIG,
  });
  await spawnDetachedWorker(nmWorkerPath, unauthDir);
  for (let i = 0; i < 60; i += 1) {
    const cur = readJob(unauthJob.id);
    if (cur?.status === "failed" || cur?.status === "complete") break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const unauthDone = readJob(unauthJob.id);
  assert.equal(unauthDone?.status, "failed");
  assert.match(unauthDone?.error ?? "", /no saved chatgpt authentication/i);

  // 2. With seeded auth + JS driver, bundled worker completes end-to-end from inside node_modules.
  await writeFile(getOracleStatePath("grok"), JSON.stringify({ cookies: [{ name: "sid", value: "ok" }] }));
  const { job: okJob, jobDir: okDir } = await createJobRecord({
    provider: "grok",
    mode: "fast",
    cwd: root,
    prompt: "Node modules worker check",
    config: DEFAULT_ORACLE_CONFIG,
  });
  await spawnDetachedWorker(nmWorkerPath, okDir, { env: { PI_ORACLE_DRIVER_MODULE: mockDriverMjs } });
  for (let i = 0; i < 60; i += 1) {
    const cur = readJob(okJob.id);
    if (cur?.status === "complete" || cur?.status === "failed") break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const okDone = readJob(okJob.id);
  assert.equal(okDone?.status, "complete");
  assert.equal((await readFile(okDone!.responsePath, "utf8")).trim(), "Ran from node_modules worker.mjs!");
});

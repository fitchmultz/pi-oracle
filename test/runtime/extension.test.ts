import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { existsSync } from "node:fs";
import fs, { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  InMemoryCredentialStore,
  validateToolArguments,
} from "@earendil-works/pi-ai";
import {
  createAgentSession,
  createCodemodeExtension,
  DEFAULT_MAX_BYTES,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type BeforeAgentStartEvent,
} from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";
import { DEFAULT_ORACLE_CONFIG, getOracleStatePath } from "../../extensions/oracle/config.ts";
import {
  parseChatGptConversationTarget,
  resolveWorkerScriptPath,
} from "../../extensions/oracle/index.ts";
import {
  acquireExclusiveProcessLock,
  cancelJob,
  cleanJobDir,
  createJobRecord,
  getAdmissionLockPath,
  getJobJsonPath,
  getProcessIdentity,
  isJobNotified,
  listJobs,
  readJob,
  releaseExclusiveProcessLock,
  spawnDetachedWorker,
  writeJsonAtomic,
} from "../../extensions/oracle/jobs.ts";
import { expectRecord } from "../support.ts";

function output(result: { structuredContent?: unknown }) {
  const { structuredContent } = result;
  expectRecord(structuredContent);
  return structuredContent;
}

function submittedJobId(result: { structuredContent?: unknown }) {
  const { jobId } = output(result);
  assert.ok(typeof jobId === "string" && jobId.length > 0);
  return jobId;
}

async function checkSessionDispatch(
  session: AgentSession,
  starts: BeforeAgentStartEvent[],
  jobsDir: string,
) {
  await session.prompt("/oracle-status");
  const initialCmdOut = session.sessionManager
    .getEntries()
    .flatMap((entry) =>
      entry.type === "custom_message" && entry.customType === "oracle-command-output"
        ? [entry]
        : [],
    );
  assert.equal(initialCmdOut.length, 1);
  assert.match(JSON.stringify(initialCmdOut[0]?.content), /chatgpt: not signed in/);

  await session.prompt("/oracle Read README.md", { expandPromptTemplates: false });
  assert.equal(session.getLastAssistantText(), "user handled");
  const dispatches = () =>
    session.sessionManager
      .getEntries()
      .flatMap((entry) =>
        entry.type === "custom_message" && entry.customType === "oracle-dispatch-request"
          ? [entry]
          : [],
      );
  assert.equal(dispatches().length, 1);
  assert.equal(dispatches()[0]?.display, false);
  assert.match(JSON.stringify(dispatches()[0]?.content), /Read README\.md/);

  await session.sendCustomMessage(
    {
      customType: "oracle-job-wakeup",
      display: false,
      content: "/oracle Do not parse this completion as a user command",
      details: { jobId: "native-completion", status: "complete" },
    },
    { triggerTurn: true, deliverAs: "followUp" },
  );
  assert.equal(session.getLastAssistantText(), "completion handled");
  assert.equal(dispatches().length, 1, "custom wakeups must never inject /oracle user guidance");
  assert.equal(starts[0]?.messageType, "user");
  assert.equal(starts[1]?.messageType, "custom");

  await session.prompt("Check the Oracle structured tool results.");
  const cmResult = session.agent.state.messages.flatMap((message) =>
    message.role === "toolResult" && message.toolCallId === "oracle-codemode-test" ? [message] : [],
  )[0];
  assert.ok(cmResult && !cmResult.isError);
  const cmText = cmResult.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
  const cmValues = /^oracle-results:(.+)$/m.exec(cmText)?.[1];
  assert.ok(cmValues !== undefined && cmValues.length > 0, cmText);
  assert.deepEqual(JSON.parse(cmValues), [
    false,
    "empty_prompt",
    [],
    "job_not_found",
    "job_not_found",
  ]);
  assert.deepEqual(await readdir(jobsDir), []);
}

async function waitForWorker(jobId: string) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const job = readJob(jobId);
    if (job?.status === "complete" || job?.status === "failed") {
      break;
    }
    await sleep(15);
  }
}

await test("extension registers tools, commands, completions, prompt guidance, codemode schemas, and lifecycle via Pi SDK", async (t) => {
  const oldEnv = { ...process.env };
  const root = await mkdtemp(join(tmpdir(), "oracle-ext-int-"));
  t.after(async () => {
    for (const key of Object.keys(process.env)) {
      if (!(key in oldEnv)) {
        delete process.env[key];
      }
    }
    Object.assign(process.env, oldEnv);
    await rm(root, { recursive: true, force: true });
  });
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
    `export async function run(ctx: { onConversation: (info: { chatUrl: string }) => Promise<void>; onArchiveUploaded: () => Promise<void> }) {
      await ctx.onConversation({ chatUrl: "https://chatgpt.com/c/ext-test-1" });
      await ctx.onArchiveUploaded();
      return { responseText: "Extension test oracle reply.", chatUrl: "https://chatgpt.com/c/ext-test-1", artifacts: [] };
    }\n`,
  );

  Object.assign(process.env, {
    PI_CODING_AGENT_DIR: agentDir,
    PI_ORACLE_DATA_DIR: dataDir,
    PI_ORACLE_JOBS_DIR: jobsDir,
    PI_ORACLE_DRIVER_MODULE: mockDriverPath,
    PI_OFFLINE: "1",
  });
  const starts: BeforeAgentStartEvent[] = [];
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: false },
    retry: { enabled: false },
  });
  const loader = new DefaultResourceLoader({
    cwd: projectDir,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [
      createCodemodeExtension(),
      (pi) => {
        pi.on("before_agent_start", (event) => {
          starts.push(event);
        });
      },
    ],
    additionalExtensionPaths: [fileURLToPath(new URL("../../", import.meta.url))],
  });
  await loader.reload();
  assert.deepEqual(loader.getExtensions().errors, []);
  assert.deepEqual(
    loader
      .getPrompts()
      .prompts.map((prompt) => prompt.name)
      .sort(),
    ["oracle", "oracle-followup"],
  );

  const ext = loader
    .getExtensions()
    .extensions.find((candidate) => candidate.commands.has("oracle-auth"));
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

  await t.test(
    "fixed-option commands provide fuzzy argument completions without mutation leaks",
    async () => {
      const authCmd = ext.commands.get("oracle-auth");
      assert.equal(typeof authCmd?.getArgumentCompletions, "function");
      assert.ok(authCmd?.getArgumentCompletions);
      const allAuth = await authCmd.getArgumentCompletions("");
      assert.deepEqual(
        allAuth?.map(({ value, label }) => ({ value, label })),
        [
          { value: "chatgpt", label: "chatgpt" },
          { value: "grok", label: "grok" },
        ],
      );
      assert.ok(
        allAuth.every(
          (item) => typeof item.description === "string" && item.description.length > 0,
        ),
      );
      assert.deepEqual(
        (await authCmd.getArgumentCompletions("   "))?.map(({ value }) => value),
        ["chatgpt", "grok"],
      );
      assert.deepEqual(
        (await authCmd.getArgumentCompletions("ch"))?.map(({ value }) => value),
        ["chatgpt"],
      );
      assert.deepEqual(
        (await authCmd.getArgumentCompletions("  CGT"))?.map(({ value }) => value),
        ["chatgpt"],
      );
      assert.deepEqual(
        (await authCmd.getArgumentCompletions("g"))?.map(({ value }) => value),
        ["grok", "chatgpt"],
      );
      assert.equal(await authCmd.getArgumentCompletions("chatgpt "), null);
      assert.equal(await authCmd.getArgumentCompletions("chatgpt extra"), null);
      assert.equal(await authCmd.getArgumentCompletions("ch apt"), null);
      assert.equal(await authCmd.getArgumentCompletions("unknown"), null);
      assert.ok(allAuth[0]);
      allAuth[0].value = "mutated";
      assert.deepEqual(
        (await authCmd.getArgumentCompletions("ch"))?.map(({ value }) => value),
        ["chatgpt"],
      );

      const cleanCmd = ext.commands.get("oracle-clean");
      assert.equal(typeof cleanCmd?.getArgumentCompletions, "function");
      assert.ok(cleanCmd?.getArgumentCompletions);
      const allClean = await cleanCmd.getArgumentCompletions("");
      assert.deepEqual(
        allClean?.map(({ value, label }) => ({ value, label })),
        [{ value: "all", label: "all" }],
      );
      assert.deepEqual(
        (await cleanCmd.getArgumentCompletions("  L"))?.map(({ value }) => value),
        ["all"],
      );
      assert.equal(await cleanCmd.getArgumentCompletions("all "), null);
      assert.equal(await cleanCmd.getArgumentCompletions("job-123"), null);

      for (const dynamicOnly of ["oracle-status", "oracle-read", "oracle-cancel"]) {
        assert.equal(ext.commands.get(dynamicOnly)?.getArgumentCompletions, undefined);
      }
    },
  );

  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    modelsStorePath: join(agentDir, "models-store.json"),
    allowModelNetwork: false,
  });
  const faux = fauxProvider();
  faux.setResponses([
    fauxAssistantMessage("user handled"),
    fauxAssistantMessage("completion handled"),
    fauxAssistantMessage(
      [
        fauxToolCall(
          "codemode",
          {
            code: [
              "const preflight = await tools.oracle_preflight({});",
              'const submit = await tools.oracle_submit({ prompt: "", tier: "instant" });',
              "const status = await tools.oracle_status({});",
              'const read = await tools.oracle_read({ jobId: "missing" });',
              'const cancel = await tools.oracle_cancel({ jobId: "missing" });',
              'text("oracle-results:" + JSON.stringify([preflight.ready, submit.code, status.jobs, read.code, cancel.code]));',
            ].join("\n"),
          },
          { id: "oracle-codemode-test" },
        ),
      ],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("Codemode complete"),
  ]);
  modelRuntime.registerNativeProvider(faux.provider);

  const extensionErrors: unknown[] = [];
  const { session } = await createAgentSession({
    cwd: projectDir,
    agentDir,
    modelRuntime,
    resourceLoader: loader,
    model: faux.getModel(),
    settingsManager,
    sessionManager: SessionManager.inMemory(projectDir),
    tools: ["codemode", "oracle_*"],
  });

  try {
    await session.bindExtensions({ mode: "json", onError: (err) => extensionErrors.push(err) });

    await checkSessionDispatch(session, starts, jobsDir);
    assert.deepEqual(extensionErrors, []);

    const findTool = (name: string) => {
      const found = session.agent.state.tools.find((tool) => tool.name === name);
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
        () =>
          validateToolArguments(tool, {
            type: "toolCall",
            id: name,
            name,
            arguments: { ...args, misspelled: true },
          }),
        /misspelled: unknown field/,
      );
    }
    const verifyOutput = (name: string, result: { structuredContent?: unknown }) => {
      const schema = catalog.get(name)?.outputSchema;
      assert.ok(schema);
      assert.ok(
        Check(schema, result.structuredContent),
        `${name}: ${JSON.stringify(result.structuredContent)}`,
      );
    };

    const unauth = await preflight.execute("c1", { provider: "chatgpt" });
    assert.equal(output(unauth)["ready"], false);
    verifyOutput("oracle_preflight", unauth);

    const unauthSubmit = await submit.execute("c2", {
      prompt: "hi",
      files: ["."],
      provider: "chatgpt",
    });
    assert.equal(unauthSubmit.isError, true);
    verifyOutput("oracle_submit", unauthSubmit);

    await writeFile(
      getOracleStatePath("chatgpt"),
      JSON.stringify({ cookies: [{ name: "sid", value: "ok" }] }),
    );
    await t.test("rejects Grok paired with a ChatGPT conversation", async () => {
      const target = { provider: "grok", chatGptConversationId: "conversation-1234" };
      const checked = await preflight.execute("grok-preflight", target);
      const submitted = await submit.execute("grok-submit", { ...target, prompt: "test" });
      assert.deepEqual([checked.isError, submitted.isError], [true, true]);
      assert.match(JSON.stringify(checked.structuredContent), /requires ChatGPT/i);
      assert.partialDeepStrictEqual(submitted.structuredContent, { code: "provider_mismatch" });
      assert.equal(listJobs({ includeAllProjects: true }).length, 0);
    });
    await t.test("rejects Grok mode on a ChatGPT job", async () => {
      const result = await submit.execute("grok-mode", {
        provider: "chatgpt",
        mode: "fast",
        prompt: "test",
      });
      assert.partialDeepStrictEqual(result.structuredContent, { code: "provider_mismatch" });
    });
    await t.test("rejects ChatGPT tier on a Grok job", async () => {
      const result = await submit.execute("chatgpt-tier", {
        provider: "grok",
        tier: "pro",
        prompt: "test",
        files: ["README.md"],
      });
      assert.equal(result.isError, true);
      assert.partialDeepStrictEqual(result.structuredContent, { code: "provider_mismatch" });
      verifyOutput("oracle_submit", result);
      assert.equal(listJobs({ includeAllProjects: true }).length, 0);
    });
    await t.test(
      "removes the job directory when the archive cannot be published",
      async (subtest) => {
        const before = (await readdir(jobsDir)).sort();
        const rename = fs.rename;
        let blocked = false;
        subtest.mock.method(
          fs,
          "rename",
          async (from: Parameters<typeof rename>[0], to: Parameters<typeof rename>[1]) => {
            if (!blocked && typeof to === "string" && to.endsWith(".tar.zst")) {
              blocked = true;
              await mkdir(to);
            }
            return rename(from, to);
          },
        );
        try {
          syncBuiltinESMExports();
          const result = await submit.execute("archive-failure", {
            provider: "chatgpt",
            prompt: "test",
            files: ["README.md"],
          });
          assert.partialDeepStrictEqual(result.structuredContent, { code: "archive_failed" });
          assert.deepEqual((await readdir(jobsDir)).sort(), before);
        } finally {
          subtest.mock.restoreAll();
          syncBuiltinESMExports();
        }
      },
    );
    await t.test("removes the job directory when Node cannot spawn the worker", async (subtest) => {
      const before = (await readdir(jobsDir)).sort();
      subtest.mock.method(childProcess, "spawn", () => {
        throw Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
      });
      try {
        syncBuiltinESMExports();
        const result = await submit.execute("launch-failure", {
          provider: "chatgpt",
          prompt: "test",
          files: ["README.md"],
        });
        assert.deepEqual((await readdir(jobsDir)).sort(), before);
        assert.partialDeepStrictEqual(result.structuredContent, { code: "dispatch_failed" });
      } finally {
        subtest.mock.restoreAll();
        syncBuiltinESMExports();
      }
    });

    const ready = await preflight.execute("c3", { provider: "chatgpt" });
    assert.equal(output(ready)["ready"], true);
    verifyOutput("oracle_preflight", ready);

    const noFiles = await submit.execute("c3b", {
      prompt: "Review without files",
      provider: "chatgpt",
    });
    assert.equal(noFiles.isError, true);
    assert.equal(output(noFiles)["code"], "files_required");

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
    assert.equal(output(evilSubmit)["code"], "invalid_conversation_id");

    const abortedCtrl = new AbortController();
    abortedCtrl.abort();
    const abortedSubmit = await submit.execute(
      "c3e",
      { prompt: "Should abort", files: ["README.md"], provider: "chatgpt", tier: "instant" },
      abortedCtrl.signal,
    );
    assert.equal(abortedSubmit.isError, true);
    assert.equal(output(abortedSubmit)["code"], "aborted");
    assert.equal(listJobs({ includeAllProjects: true }).length, 0);

    const dispatched = await submit.execute("c4", {
      prompt: "Review README",
      files: ["README.md"],
      provider: "chatgpt",
      tier: "instant",
    });
    assert.notEqual(dispatched.isError, true, JSON.stringify(dispatched.content));
    const jobId = submittedJobId(dispatched);
    verifyOutput("oracle_submit", dispatched);
    assert.equal(readJob(jobId)?.tier, "instant");

    await waitForWorker(jobId);
    assert.equal(readJob(jobId)?.status, "complete");

    const readRes = await readTool.execute("c5", { jobId: jobId.slice(0, 8) });
    assert.notEqual(readRes.isError, true);
    assert.equal(output(readRes)["responseText"], "Extension test oracle reply.");
    verifyOutput("oracle_read", readRes);
    verifyOutput("oracle_status", await statusTool.execute("status-job", { jobId }));
    verifyOutput("oracle_status", await statusTool.execute("status-list", {}));

    const responsePath = readJob(jobId)?.responsePath;
    assert.ok(responsePath !== undefined && responsePath.length > 0);
    for (const [label, unit, exactAscii] of [
      ["long-read", "😺", false],
      ["cjk-read", "漢", false],
      ["ascii-read", "aa", true],
    ] as const) {
      const reply = unit.repeat(DEFAULT_MAX_BYTES) + ` End of ${label}.`;
      await writeFile(responsePath, reply);
      const res = await readTool.execute(label, { jobId });
      verifyOutput("oracle_read", res);
      const payload = output(res);
      assert.ok(Boolean(payload["responseTruncated"]));
      assert.ok(typeof payload["responseText"] === "string");
      assert.equal(payload["responsePath"], responsePath);
      assert.ok(payload["responseText"].endsWith("... [truncated]"));
      const byteLen = Buffer.byteLength(payload["responseText"], "utf8");
      if (exactAscii) {
        assert.equal(byteLen, DEFAULT_MAX_BYTES);
      } else {
        assert.ok(byteLen <= DEFAULT_MAX_BYTES);
      }
    }

    const cancelDone = await cancelTool.execute("c6", { jobId: jobId.slice(0, 8) });
    assert.equal(output(cancelDone)["cancelled"], false);
    verifyOutput("oracle_cancel", cancelDone);
    const [cancelMessage] = cancelDone.content;
    assert.ok(cancelMessage);
    assert.match(cancelMessage.type === "text" ? cancelMessage.text : "", /not cancellable/i);

    const otherProject = join(root, "other-project");
    await mkdir(otherProject, { recursive: true });
    const otherArchive = join(root, "other-queued.tar.zst");
    await writeFile(otherArchive, "dummy-archive");
    const { job: otherJob } = await createJobRecord({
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

    assert.equal(existsSync(otherArchive), true);
    await cancelJob(otherJob.id);
    assert.equal(existsSync(otherArchive), false);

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
      phase: "awaiting_response",
      workerPid: process.pid,
      workerStartToken: selfToken,
    });

    await writeFile(getOracleStatePath("grok"), JSON.stringify({ cookies: [] }));
    const storageFull = await submit.execute("c8b", {
      prompt: "Grok job with files",
      files: ["README.md"],
      provider: "grok",
      mode: "auto",
    });
    assert.equal(storageFull.isError, true);
    assert.equal(output(storageFull)["code"], "storage_full");

    const zeroArchiveFollowUp = await submit.execute("c8c", {
      prompt: "Follow-up with no files",
      followUpJobId: jobId,
    });
    assert.notEqual(zeroArchiveFollowUp.isError, true);
    const followUpId = submittedJobId(zeroArchiveFollowUp);
    await cancelJob(followUpId);
    await cleanJobDir(followUpId);

    await t.test(
      "admission lock wait aborts on caller signal and resumes once released",
      async () => {
        const lockPath = getAdmissionLockPath();
        const heldLock = await acquireExclusiveProcessLock(lockPath);
        assert.ok(heldLock, "expected to acquire admission.lock for contention test");
        try {
          const abortWhileWaiting = new AbortController();
          const abortStarted = performance.now();
          const abortTimer = setTimeout(() => abortWhileWaiting.abort(), 60);
          try {
            const aborted = await submit.execute(
              "c8d-lock-abort",
              {
                prompt: "Aborted while waiting for admission lock",
                followUpJobId: jobId,
              },
              abortWhileWaiting.signal,
            );
            assert.equal(aborted.isError, true);
            assert.equal(output(aborted)["code"], "aborted");
            assert.ok(performance.now() - abortStarted >= 40, "expected wait until abort signal");
          } finally {
            clearTimeout(abortTimer);
          }

          const reclaimPath = `${lockPath}.reclaim`;
          await writeFile(reclaimPath, "{not-valid-reclaim");
          try {
            const pendingSubmit = submit.execute("c8e-lock-release", {
              prompt: "Proceeds once admission lock releases",
              followUpJobId: jobId,
            });
            const pendingState = await Promise.race([pendingSubmit, sleep(60, "still-waiting")]);
            assert.equal(
              pendingState,
              "still-waiting",
              "expected submission to remain pending while admission.lock is held",
            );
            await releaseExclusiveProcessLock(lockPath, heldLock.nonce);
            const afterRelease = await pendingSubmit;
            assert.notEqual(afterRelease.isError, true);
            const resumedId = submittedJobId(afterRelease);
            await cancelJob(resumedId);
            await cleanJobDir(resumedId);
          } finally {
            await rm(reclaimPath, { force: true });
          }
        } finally {
          await releaseExclusiveProcessLock(lockPath, heldLock.nonce);
        }

        await writeFile(lockPath, "{not-valid-json");
        try {
          const unreadable = await submit.execute("c8f-lock-unreadable", {
            prompt: "Should fail explicitly on unreadable admission lock",
            followUpJobId: jobId,
          });
          assert.equal(unreadable.isError, true);
          const payload = output(unreadable);
          assert.equal(payload["code"], "dispatch_failed");
          assert.match(String(payload["message"]), /unreadable or malformed/i);
          assert.equal(existsSync(lockPath), true, "unreadable lock must not be deleted");
        } finally {
          await rm(lockPath, { force: true });
        }
      },
    );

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
    assert.equal(output(queueFull)["code"], "queue_full");

    const makeCompleted = async (id: string, sessionId?: string) => {
      const record = await createJobRecord({
        id,
        sessionId,
        provider: "chatgpt",
        cwd: projectDir,
        prompt: "Native command fixture",
        config: DEFAULT_ORACLE_CONFIG,
      });
      await writeFile(record.job.responsePath, "Saved answer");
      await writeJsonAtomic(getJobJsonPath(record.jobDir), {
        ...record.job,
        status: "complete",
        phase: "complete",
      });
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
        const payload = output(result);
        assert.equal(payload["code"], "ambiguous_job_id");
        const { candidateJobIds, ...withoutCandidates } = payload;
        assert.ok(
          Array.isArray(candidateJobIds) &&
            candidateJobIds.every((id: unknown) => typeof id === "string"),
        );
        assert.deepEqual([...candidateJobIds].sort(), ["abc-001", "abc-002"]);
        const schema = catalog.get(tool.name)?.outputSchema;
        assert.ok(schema && "anyOf" in schema && Array.isArray(schema.anyOf));
        assert.equal(Check(schema, withoutCandidates), false);
        assert.ok(schema.anyOf.every((branch: { type?: string }) => branch.type === "object"));
        if (tool === preflight) {
          assert.equal(payload["ready"], false);
        }
      });
    }
    const commandOutputs = () =>
      session.sessionManager
        .getEntries()
        .flatMap((entry) =>
          entry.type === "custom_message" && entry.customType === "oracle-command-output"
            ? [entry.content]
            : [],
        );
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
    try {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    } finally {
      session.dispose();
    }
  }
});

await test("parseChatGptConversationTarget enforces https chatgpt.com and resolveWorkerScriptPath prefers source worker outside node_modules", () => {
  assert.deepEqual(parseChatGptConversationTarget("69e6a8a5-f574-83e7-b58a-74ba1f8fc50d"), {
    conversationId: "69e6a8a5-f574-83e7-b58a-74ba1f8fc50d",
    chatUrl: "https://chatgpt.com/c/69e6a8a5-f574-83e7-b58a-74ba1f8fc50d",
  });
  assert.deepEqual(parseChatGptConversationTarget("https://chatgpt.com/c/abc12345"), {
    conversationId: "abc12345",
    chatUrl: "https://chatgpt.com/c/abc12345",
  });
  assert.equal(parseChatGptConversationTarget("https://chat.openai.com/c/abc12345"), undefined);
  assert.equal(
    parseChatGptConversationTarget("https://chatgpt.com.evil.example/c/abc12345"),
    undefined,
  );
  assert.equal(parseChatGptConversationTarget("http://chatgpt.com/c/abc12345"), undefined);
  assert.equal(
    parseChatGptConversationTarget("https://chatgpt.com/g/not-a-conversation"),
    undefined,
  );

  assert.match(resolveWorkerScriptPath(), /worker\.ts$/);
});

await test("bundled worker.mjs executes cleanly under node_modules via plain Node without TS type-stripping errors", async (t) => {
  const oldEnv = { ...process.env };
  const root = await mkdtemp(join(tmpdir(), "oracle-nm-worker-"));
  t.after(async () => {
    for (const key of Object.keys(process.env)) {
      if (!(key in oldEnv)) {
        delete process.env[key];
      }
    }
    Object.assign(process.env, oldEnv);
    await rm(root, { recursive: true, force: true });
  });
  const pkgWorkerDir = join(root, "node_modules", "pi-oracle", "extensions", "oracle");
  const jobsDir = join(root, "jobs");
  const dataDir = join(root, "data");
  await mkdir(pkgWorkerDir, { recursive: true });
  await mkdir(jobsDir, { recursive: true });
  await mkdir(join(dataDir, "state"), { recursive: true });

  const builtWorkerSrc = fileURLToPath(
    new URL("../../extensions/oracle/worker.mjs", import.meta.url),
  );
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

  Object.assign(process.env, {
    PI_ORACLE_DATA_DIR: dataDir,
    PI_ORACLE_JOBS_DIR: jobsDir,
  });
  const { job: unauthJob, jobDir: unauthDir } = await createJobRecord({
    provider: "chatgpt",
    tier: "instant",
    cwd: root,
    prompt: "No auth check",
    config: DEFAULT_ORACLE_CONFIG,
  });
  await spawnDetachedWorker(nmWorkerPath, unauthDir);
  await waitForWorker(unauthJob.id);
  const unauthDone = readJob(unauthJob.id);
  assert.equal(unauthDone?.status, "failed");
  assert.match(unauthDone.error ?? "", /no saved chatgpt authentication/i);

  await writeFile(
    getOracleStatePath("grok"),
    JSON.stringify({ cookies: [{ name: "sid", value: "ok" }] }),
  );
  const { job: okJob, jobDir: okDir } = await createJobRecord({
    provider: "grok",
    mode: "fast",
    cwd: root,
    prompt: "Node modules worker check",
    config: DEFAULT_ORACLE_CONFIG,
  });
  await spawnDetachedWorker(nmWorkerPath, okDir, {
    env: { PI_ORACLE_DRIVER_MODULE: mockDriverMjs },
  });
  await waitForWorker(okJob.id);
  const okDone = readJob(okJob.id);
  assert.equal(okDone?.status, "complete");
  assert.equal(
    (await readFile(okDone.responsePath, "utf8")).trim(),
    "Ran from node_modules worker.mjs!",
  );
});

await test("session_start scopes project cleanup retention to matching cwd while preserving global pruning", async (t) => {
  const oldEnv = { ...process.env };
  const root = await mkdtemp(join(tmpdir(), "oracle-cleanup-scope-"));
  t.after(async () => {
    for (const key of Object.keys(process.env)) {
      if (!(key in oldEnv)) {
        delete process.env[key];
      }
    }
    Object.assign(process.env, oldEnv);
    await rm(root, { recursive: true, force: true });
  });

  const agentDir = join(root, "agent");
  const dataDir = join(root, "oracle-data");
  const jobsDir = join(root, "jobs");
  const projectA = join(root, "project-a");
  const projectAPrefix = join(root, "project-a-other");
  const projectB = join(root, "project-b");
  for (const dir of [
    agentDir,
    join(dataDir, "state"),
    jobsDir,
    join(projectA, ".pi"),
    projectAPrefix,
    projectB,
  ]) {
    await mkdir(dir, { recursive: true });
  }
  await writeFile(
    join(agentDir, "oracle.json"),
    JSON.stringify({
      cleanup: { completeJobRetentionMs: 600_000, failedJobRetentionMs: 1_200_000 },
    }),
  );
  Object.assign(process.env, {
    PI_CODING_AGENT_DIR: agentDir,
    PI_ORACLE_DATA_DIR: dataDir,
    PI_ORACLE_JOBS_DIR: jobsDir,
    PI_OFFLINE: "1",
  });

  const seed = async (id: string, cwd: string, status: "complete" | "failed", ageMs: number) => {
    const completedAt = new Date(Date.now() - ageMs).toISOString();
    const { job, jobDir } = await createJobRecord({
      id,
      provider: "chatgpt",
      tier: "instant",
      cwd,
      prompt: id,
      config: DEFAULT_ORACLE_CONFIG,
    });
    await writeJsonAtomic(getJobJsonPath(jobDir), {
      ...job,
      status,
      phase: status,
      completedAt,
      updatedAt: completedAt,
    });
  };
  const runStart = async (cwd: string, projectTrusted: boolean) => {
    const settingsManager = SettingsManager.inMemory(
      { compaction: { enabled: false }, retry: { enabled: false } },
      { projectTrusted },
    );
    const loader = new DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noThemes: true,
      noContextFiles: true,
      additionalExtensionPaths: [fileURLToPath(new URL("../../", import.meta.url))],
    });
    await loader.reload();
    const modelRuntime = await ModelRuntime.create({
      credentials: new InMemoryCredentialStore(),
      modelsPath: null,
      modelsStorePath: join(agentDir, "models-store.json"),
      allowModelNetwork: false,
    });
    const faux = fauxProvider();
    modelRuntime.registerNativeProvider(faux.provider);
    const { session } = await createAgentSession({
      cwd,
      agentDir,
      modelRuntime,
      resourceLoader: loader,
      model: faux.getModel(),
      settingsManager,
      sessionManager: SessionManager.inMemory(cwd),
      tools: ["oracle_*"],
    });
    try {
      await session.bindExtensions({ mode: "json" });
    } finally {
      try {
        await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      } finally {
        session.dispose();
      }
    }
  };

  const zeroCleanup = JSON.stringify({
    cleanup: { completeJobRetentionMs: 0, failedJobRetentionMs: 0 },
  });
  await writeFile(join(projectA, ".pi", "oracle.json"), zeroCleanup);
  await seed("a-recent", projectA, "complete", 5_000);
  await seed("b-recent", projectB, "complete", 5_000);
  await seed("b-expired", projectB, "failed", 1_500_000);
  await seed("a-prefix", projectAPrefix, "complete", 5_000);
  await runStart(`${projectA}/`, true);
  assert.equal(readJob("a-recent"), undefined);
  assert.ok(readJob("b-recent"));
  assert.ok(readJob("a-prefix"));
  assert.equal(readJob("b-expired"), undefined);

  await writeFile(
    join(projectA, ".pi", "oracle.json"),
    JSON.stringify({ cleanup: { completeJobRetentionMs: 86_400_000 } }),
  );
  await seed("a-kept", projectA, "complete", 900_000);
  await seed("b-global", projectB, "complete", 900_000);
  await runStart(projectA, true);
  assert.ok(readJob("a-kept"));
  assert.equal(readJob("b-global"), undefined);

  await writeFile(join(projectA, ".pi", "oracle.json"), zeroCleanup);
  await seed("untrusted-a", projectA, "complete", 5_000);
  await seed("untrusted-b-expired", projectB, "complete", 900_000);
  await runStart(projectA, false);
  assert.ok(readJob("untrusted-a"));
  assert.equal(readJob("untrusted-b-expired"), undefined);
});

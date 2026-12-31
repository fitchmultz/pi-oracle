import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs, { mkdir, readdir, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test from "node:test";
import {
  parseChatGptConversationTarget,
  resolveWorkerScriptPath,
} from "../../extensions/oracle/index.ts";
import { listJobs } from "../../extensions/oracle/jobs.ts";
import { testDir } from "../support.ts";
import { createOracleSession, structuredOutput, writeAuthState } from "./sdk-fixture.ts";

await test("enforces auth, provider/model pairing, file requirements, conversation URL security, and abort before dispatch", async (t) => {
  await using fx = await createOracleSession(t, "oracle-dispatch-val-");
  const preflight = fx.tool("oracle_preflight");
  const submit = fx.tool("oracle_submit");

  const unauthPreflight = await preflight.execute("unauth-preflight", { provider: "chatgpt" });
  assert.equal(structuredOutput(unauthPreflight)["ready"], false);
  fx.verifyOutput("oracle_preflight", unauthPreflight);

  const unauthSubmit = await submit.execute("unauth-submit", {
    prompt: "hi",
    files: ["."],
    provider: "chatgpt",
  });
  assert.equal(unauthSubmit.isError, true);
  assert.equal(structuredOutput(unauthSubmit)["code"], "auth_required");
  fx.verifyOutput("oracle_submit", unauthSubmit);

  await writeAuthState("chatgpt");
  const ready = await preflight.execute("ready-preflight", { provider: "chatgpt" });
  assert.equal(structuredOutput(ready)["ready"], true);
  fx.verifyOutput("oracle_preflight", ready);

  const grokConversation = { provider: "grok", chatGptConversationId: "conversation-1234" };
  const grokPreflight = await preflight.execute("grok-preflight", grokConversation);
  const grokSubmit = await submit.execute("grok-submit", { ...grokConversation, prompt: "test" });
  assert.deepEqual([grokPreflight.isError, grokSubmit.isError], [true, true]);
  assert.match(JSON.stringify(grokPreflight.structuredContent), /requires ChatGPT/i);
  assert.partialDeepStrictEqual(grokSubmit.structuredContent, { code: "provider_mismatch" });

  const grokModeOnChatGpt = await submit.execute("grok-mode", {
    provider: "chatgpt",
    mode: "fast",
    prompt: "test",
  });
  assert.partialDeepStrictEqual(grokModeOnChatGpt.structuredContent, { code: "provider_mismatch" });

  const chatGptTierOnGrok = await submit.execute("chatgpt-tier", {
    provider: "grok",
    tier: "pro",
    prompt: "test",
    files: ["README.md"],
  });
  assert.equal(chatGptTierOnGrok.isError, true);
  assert.partialDeepStrictEqual(chatGptTierOnGrok.structuredContent, { code: "provider_mismatch" });
  fx.verifyOutput("oracle_submit", chatGptTierOnGrok);

  const noFiles = await submit.execute("no-files", {
    prompt: "Review without files",
    provider: "chatgpt",
  });
  assert.equal(noFiles.isError, true);
  assert.equal(structuredOutput(noFiles)["code"], "files_required");

  const conflictArgs = {
    followUpJobId: "job-00-0000-4000-8000-000000000000",
    chatGptConversationId: "conv-conflict-123",
  };
  const conflictPreflight = await preflight.execute("conflict-preflight", conflictArgs);
  assert.equal(conflictPreflight.isError, true);
  fx.verifyOutput("oracle_preflight", conflictPreflight);
  const conflictPayload = structuredOutput(conflictPreflight);
  assert.equal(conflictPayload["ready"], false);
  assert.match(
    String(conflictPayload["blocker"]),
    /Specify either followUpJobId or chatGptConversationId, not both/i,
  );
  const conflictSubmit = await submit.execute("conflict-submit", {
    ...conflictArgs,
    prompt: "Should fail before dispatch",
  });
  assert.equal(conflictSubmit.isError, true);
  assert.equal(structuredOutput(conflictSubmit)["code"], "conflicting_follow_up_targets");
  fx.verifyOutput("oracle_submit", conflictSubmit);

  const evilUrl = "https://chatgpt.com.evil.example/c/abc12345";
  const evilPreflight = await preflight.execute("evil-preflight", {
    chatGptConversationId: evilUrl,
  });
  assert.equal(evilPreflight.isError, true);
  const evilSubmit = await submit.execute("evil-submit", {
    prompt: "Exfil attempt",
    files: ["README.md"],
    chatGptConversationId: evilUrl,
  });
  assert.equal(evilSubmit.isError, true);
  assert.equal(structuredOutput(evilSubmit)["code"], "invalid_conversation_id");

  const abortedCtrl = new AbortController();
  abortedCtrl.abort();
  const abortedSubmit = await submit.execute(
    "aborted-submit",
    { prompt: "Should abort", files: ["README.md"], provider: "chatgpt", tier: "instant" },
    abortedCtrl.signal,
  );
  assert.equal(abortedSubmit.isError, true);
  assert.equal(structuredOutput(abortedSubmit)["code"], "aborted");
  assert.equal(listJobs({ includeAllProjects: true }).length, 0);
});

await test("parseChatGptConversationTarget enforces bare IDs and https://chatgpt.com/c/<id>, and resolveWorkerScriptPath selects source vs bundled worker", async (t) => {
  assert.deepEqual(parseChatGptConversationTarget("69e6a8a5-f574-83e7-b58a-74ba1f8fc50d"), {
    conversationId: "69e6a8a5-f574-83e7-b58a-74ba1f8fc50d",
    chatUrl: "https://chatgpt.com/c/69e6a8a5-f574-83e7-b58a-74ba1f8fc50d",
  });
  assert.deepEqual(parseChatGptConversationTarget("https://chatgpt.com/c/abc12345"), {
    conversationId: "abc12345",
    chatUrl: "https://chatgpt.com/c/abc12345",
  });
  for (const rejected of [
    "https://chat.openai.com/c/abc12345",
    "https://chatgpt.com.evil.example/c/abc12345",
    "http://chatgpt.com/c/abc12345",
    "https://chatgpt.com/g/not-a-conversation",
  ]) {
    assert.equal(parseChatGptConversationTarget(rejected), undefined);
  }

  assert.match(resolveWorkerScriptPath(), /worker\.ts$/);
  const root = await testDir(t, "oracle-worker-resolve-");
  const nmDir = join(root, "node_modules", "pi-oracle", "extensions", "oracle");
  await mkdir(nmDir, { recursive: true });
  const nmSource = join(nmDir, "worker.ts");
  const nmBundled = join(nmDir, "worker.mjs");
  assert.throws(
    () => resolveWorkerScriptPath(nmSource, nmBundled),
    /Missing bundled Oracle worker/,
  );
  await writeFile(nmBundled, "");
  assert.equal(resolveWorkerScriptPath(nmSource, nmBundled), nmBundled);
});

await test("removes the job directory when archive publishing or worker spawn fails", async (t) => {
  await using fx = await createOracleSession(t, "oracle-dispatch-cleanup-");
  await writeAuthState("chatgpt");
  const submit = fx.tool("oracle_submit");

  await t.test("archive publish failure", async (subtest) => {
    const before = (await readdir(fx.workspace.jobsDir)).sort();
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
      assert.deepEqual((await readdir(fx.workspace.jobsDir)).sort(), before);
    } finally {
      subtest.mock.restoreAll();
      syncBuiltinESMExports();
    }
  });

  await t.test("worker spawn failure", async (subtest) => {
    const before = (await readdir(fx.workspace.jobsDir)).sort();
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
      assert.partialDeepStrictEqual(result.structuredContent, { code: "dispatch_failed" });
      assert.deepEqual((await readdir(fx.workspace.jobsDir)).sort(), before);
    } finally {
      subtest.mock.restoreAll();
      syncBuiltinESMExports();
    }
  });
});

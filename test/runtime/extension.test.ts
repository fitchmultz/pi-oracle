import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import test from "node:test";
import { fauxAssistantMessage, fauxToolCall, validateToolArguments } from "@earendil-works/pi-ai";
import {
  createCodemodeExtension,
  type BeforeAgentStartEvent,
} from "@earendil-works/pi-coding-agent";
import { createOracleSession } from "./sdk-fixture.ts";

await test("registers prompts, tools, commands, strict input schemas, and fixed-option completions via Pi SDK", async (t) => {
  await using fx = await createOracleSession(t, "oracle-ext-reg-");
  assert.deepEqual(fx.loader.getExtensions().errors, []);
  assert.deepEqual(fx.extensionErrors, []);
  assert.deepEqual(
    fx.loader
      .getPrompts()
      .prompts.map((prompt) => prompt.name)
      .sort(),
    ["oracle", "oracle-followup"],
  );

  const ext = fx.loader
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

  const validInputs: Record<string, Record<string, string | number>> = {
    oracle_preflight: { provider: "chatgpt" },
    oracle_submit: { prompt: "test", tier: "instant" },
    oracle_status: { limit: 2 },
    oracle_read: { jobId: "test" },
    oracle_cancel: { jobId: "test" },
  };
  for (const [name, args] of Object.entries(validInputs)) {
    const tool = fx.catalog.get(name);
    assert.ok(tool?.outputSchema, `${name} should publish an outputSchema`);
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

  const authCmd = ext.commands.get("oracle-auth");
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
    allAuth.every((item) => typeof item.description === "string" && item.description.length > 0),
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
  for (const rejected of ["chatgpt ", "chatgpt extra", "ch apt", "unknown"]) {
    assert.equal(await authCmd.getArgumentCompletions(rejected), null);
  }
  assert.ok(allAuth[0]);
  allAuth[0].value = "mutated";
  assert.deepEqual(
    (await authCmd.getArgumentCompletions("ch"))?.map(({ value }) => value),
    ["chatgpt"],
  );

  const cleanCmd = ext.commands.get("oracle-clean");
  assert.ok(cleanCmd?.getArgumentCompletions);
  assert.deepEqual(
    (await cleanCmd.getArgumentCompletions(""))?.map(({ value, label }) => ({ value, label })),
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
});

await test("routes slash commands, scopes /oracle fallback guidance to user messages, and exposes structured tools to codemode", async (t) => {
  const starts: BeforeAgentStartEvent[] = [];
  await using fx = await createOracleSession(t, "oracle-ext-flow-", {
    tools: ["codemode", "oracle_*"],
    extensionFactories: [
      createCodemodeExtension(),
      (pi) => {
        pi.on("before_agent_start", (event) => {
          starts.push(event);
        });
      },
    ],
    responses: [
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
    ],
  });

  await fx.session.prompt("/oracle-status");
  const statusOutputs = fx.commandOutputs();
  assert.equal(statusOutputs.length, 1);
  assert.match(JSON.stringify(statusOutputs[0]), /chatgpt: not signed in/);

  await fx.session.prompt("/oracle Read README.md", { expandPromptTemplates: false });
  assert.equal(fx.session.getLastAssistantText(), "user handled");
  const dispatches = () =>
    fx.session.sessionManager
      .getEntries()
      .flatMap((entry) =>
        entry.type === "custom_message" && entry.customType === "oracle-dispatch-request"
          ? [entry]
          : [],
      );
  assert.equal(dispatches().length, 1);
  assert.equal(dispatches()[0]?.display, false);
  assert.match(JSON.stringify(dispatches()[0]?.content), /Read README\.md/);

  await fx.session.sendCustomMessage(
    {
      customType: "oracle-job-wakeup",
      display: false,
      content: "/oracle Do not parse this completion as a user command",
      details: { jobId: "native-completion", status: "complete" },
    },
    { triggerTurn: true, deliverAs: "followUp" },
  );
  assert.equal(fx.session.getLastAssistantText(), "completion handled");
  assert.equal(dispatches().length, 1, "custom wakeups must never inject /oracle user guidance");
  assert.equal(starts[0]?.messageType, "user");
  assert.equal(starts[1]?.messageType, "custom");

  await fx.session.prompt("Check the Oracle structured tool results.");
  const cmResult = fx.session.agent.state.messages.flatMap((message) =>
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
  assert.deepEqual(await readdir(fx.workspace.jobsDir), []);
  assert.deepEqual(fx.extensionErrors, []);
});

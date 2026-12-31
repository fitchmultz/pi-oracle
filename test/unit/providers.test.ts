import assert from "node:assert/strict";
import test from "node:test";
import type { ChatGptTier } from "../../extensions/oracle/config.ts";
import {
  verifyChatGptSliderBounds,
  verifyChatGptSliderSelected,
} from "../../extensions/oracle/providers/chatgpt.ts";
import {
  canonicalizeGrokUrl,
  classifyPageReadiness,
  detectUploadErrorText,
  extractChatGptConversation,
  isSendAccepted,
  isTurnComplete,
  sanitizeArtifactName,
  waitUntil,
} from "../../extensions/oracle/providers/common.ts";
import { isGrokStopLabel } from "../../extensions/oracle/providers/grok.ts";

await test("conversation URL helpers canonicalize provider URLs and reject foreign or non-HTTPS origins", () => {
  assert.deepEqual(
    extractChatGptConversation(
      "https://chatgpt.com/c/69e6a8a5-f574-83e7-b58a-74ba1f8fc50d?ref=home",
    ),
    {
      chatUrl: "https://chatgpt.com/c/69e6a8a5-f574-83e7-b58a-74ba1f8fc50d",
      conversationId: "69e6a8a5-f574-83e7-b58a-74ba1f8fc50d",
    },
  );
  assert.deepEqual(extractChatGptConversation("https://chatgpt.com/"), {
    chatUrl: "https://chatgpt.com/",
  });

  assert.deepEqual(
    canonicalizeGrokUrl(
      "https://grok.com/c/75605147-b547-4a47-98b0-0b557ff83bc7?rid=8e7ff1ea-7f33-4a94-90ea-8c28a5b3eb66",
    ),
    {
      chatUrl: "https://grok.com/c/75605147-b547-4a47-98b0-0b557ff83bc7",
      conversationId: "75605147-b547-4a47-98b0-0b557ff83bc7",
    },
  );
  assert.deepEqual(canonicalizeGrokUrl("https://grok.com/?rid=abc"), {
    chatUrl: "https://grok.com/",
  });

  for (const [host, parse] of [
    ["chatgpt.com", extractChatGptConversation],
    ["grok.com", canonicalizeGrokUrl],
  ] as const) {
    for (const url of [
      `http://${host}/c/abc`,
      `https://${host}.example.org/c/abc`,
      `https://${host}:8443/c/abc`,
      `blob:https://${host}/c/abc`,
      "not a URL",
    ]) {
      assert.equal(parse(url), undefined, url);
    }
  }
});

await test("sanitizeArtifactName prevents path traversal and deduplicates repeated names", () => {
  const used = new Set<string>();
  assert.equal(sanitizeArtifactName("../../etc/passwd", 0, used), "passwd");
  assert.equal(sanitizeArtifactName("report.md", 1, used), "report.md");
  assert.equal(sanitizeArtifactName("report.md", 2, used), "report-2.md");
  assert.equal(sanitizeArtifactName("report.md", 3, used), "report-3.md");
  assert.equal(sanitizeArtifactName("...", 4, used), "artifact-5.bin");
});

await test("waitUntil retries transient navigation errors and fails fast on non-transient errors", async () => {
  let transientCalls = 0;
  const recovered = await waitUntil(
    async () => {
      transientCalls += 1;
      if (transientCalls < 3) {
        throw new Error("Execution context was destroyed, most likely because of a navigation");
      }
      return "ok";
    },
    { timeoutMs: 2_000, pollMs: 5, description: "transient recovery" },
  );
  assert.equal(recovered, "ok");
  assert.equal(transientCalls, 3);

  let fatalCalls = 0;
  await assert.rejects(
    () =>
      waitUntil(
        async () => {
          fatalCalls += 1;
          throw new Error("ChatGPT rejected archive upload: file too large");
        },
        { timeoutMs: 10_000, pollMs: 5, description: "fatal rejection" },
      ),
    /ChatGPT rejected archive upload/,
  );
  assert.equal(fatalCalls, 1);
});

await test("send acceptance, turn completion, and Grok stop label matching handle follow-ups, artifacts, and errors", () => {
  const followUp = {
    isFollowUp: true,
    preSendUrl: "https://chatgpt.com/c/abc123",
    currentUrl: "https://chatgpt.com/c/abc123",
    isGenerating: false,
    hasNewTurn: false,
  };
  assert.equal(isSendAccepted(followUp), false);
  assert.equal(isSendAccepted({ ...followUp, isGenerating: true }), true);
  assert.equal(
    isSendAccepted({
      ...followUp,
      isFollowUp: false,
      preSendUrl: "https://chatgpt.com/",
      currentUrl: "https://chatgpt.com/c/new999",
    }),
    true,
  );

  const baseTurn = {
    isGenerating: false,
    hasNewTurn: true,
    copyReady: true,
    latestText: "",
    latestArtifactCount: 0,
  };
  assert.equal(isTurnComplete({ ...baseTurn, latestArtifactCount: 1 }), true);
  assert.equal(isTurnComplete(baseTurn), false);
  assert.equal(
    isTurnComplete({
      ...baseTurn,
      isGenerating: true,
      latestText: "partial",
      latestArtifactCount: 1,
    }),
    false,
  );
  assert.equal(
    isTurnComplete({
      ...baseTurn,
      latestText: "partial answer before disconnect",
      errorBanner: "Something went wrong",
    }),
    false,
  );

  for (const [label, expected] of [
    ["Stop model response", true],
    ["Stop generating", true],
    ["Stop", true],
    ["Copy response", false],
  ] as const) {
    assert.equal(isGrokStopLabel(label), expected, label);
  }
});

await test("ChatGPT slider verification rejects missing sliders, unknown ranges, missing announcements, and mismatches", () => {
  const boundFailures: ReadonlyArray<
    readonly [Parameters<typeof verifyChatGptSliderBounds>[0], ChatGptTier, RegExp]
  > = [
    [{ found: false, min: null, max: null, now: null }, "instant", /not found/i],
    [{ found: true, min: null, max: 4, now: 0 }, "instant", /missing ARIA numeric bounds/i],
    [
      { found: true, min: 0, max: 2, now: 0, announcement: "Medium, 2 of 3" },
      "instant",
      /unsupported.*0\.\.2/i,
    ],
    [
      { found: true, min: 0, max: 5, now: 4, announcement: "Sol, 5 of 6" },
      "pro",
      /unsupported.*0\.\.5/i,
    ],
  ];
  for (const [state, tier, pattern] of boundFailures) {
    assert.throws(() => verifyChatGptSliderBounds(state, tier), pattern);
  }

  const selectionFailures: ReadonlyArray<
    readonly [Parameters<typeof verifyChatGptSliderSelected>[0], ChatGptTier, RegExp]
  > = [
    [{ found: true, min: 0, max: 4, now: 4 }, "pro", /no accessible tier announcement/i],
    [
      { found: true, min: 0, max: 4, now: 4, announcement: "Instant, 1 of 5" },
      "pro",
      /announcement mismatch/i,
    ],
    [
      { found: true, min: 0, max: 4, now: 2, announcement: "Extra high, 4 of 5" },
      "high",
      /announcement mismatch/i,
    ],
  ];
  for (const [state, tier, pattern] of selectionFailures) {
    assert.throws(() => verifyChatGptSliderSelected(state, tier), pattern);
  }

  assert.doesNotThrow(() =>
    verifyChatGptSliderSelected(
      { found: true, min: 0, max: 4, now: 4, announcement: "Pro, 5 of 5" },
      "pro",
    ),
  );
});

await test("page readiness and upload error classifiers distinguish live states from failures", () => {
  const authed = { authenticated: true, hasComposer: true, hasModelButton: true };
  const unauth = { authenticated: false, hasComposer: false, hasModelButton: false };
  const readinessCases: ReadonlyArray<
    readonly [Parameters<typeof classifyPageReadiness>[0], ReturnType<typeof classifyPageReadiness>]
  > = [
    [{ ...authed, bodyText: "Ask anything" }, "ready"],
    [
      { ...authed, bodyText: "User: debug Cloudflare captcha verification error in our Worker" },
      "ready",
    ],
    [{ ...unauth, authReason: "login_required", bodyText: "Log in" }, "login_required"],
    [
      {
        ...unauth,
        authReason: "redirected",
        url: "https://auth.openai.com/log-in",
        bodyText: "Welcome back",
      },
      "login_required",
    ],
    [{ ...unauth, authReason: "redirected", url: "about:blank", bodyText: "" }, "loading"],
    [{ ...unauth, bodyText: "Just a moment... Verify you are human" }, "challenge"],
    [{ ...unauth, bodyText: "502 Bad Gateway" }, "outage"],
    [
      {
        authenticated: true,
        bodyText: "Loading workspace...",
        hasComposer: false,
        hasModelButton: false,
      },
      "loading",
    ],
  ];
  for (const [input, expected] of readinessCases) {
    assert.equal(classifyPageReadiness(input), expected);
  }

  for (const [input, pattern] of [
    [
      { formText: "context.tar.zst\nCould not upload context.tar.zst", newAlerts: [] },
      /Could not upload/i,
    ],
    [
      {
        formText:
          "Failed upload: Please ensure your network settings allow access to this site (files.oaiusercontent.com)",
        newAlerts: [],
      },
      /files\.oaiusercontent\.com/i,
    ],
    [{ formText: "context.tar.zst", newAlerts: ["Unable to upload file"] }, /Unable to upload/i],
  ] as const) {
    assert.match(detectUploadErrorText(input) ?? "", pattern);
  }
  assert.equal(
    detectUploadErrorText({ formText: "context.tar.zst\nAsk anything", newAlerts: [] }),
    undefined,
  );
});

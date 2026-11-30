import assert from "node:assert/strict";
import test from "node:test";
import {
  CHATGPT_TIER_STEP,
  verifyChatGptSliderBounds,
  verifyChatGptSliderSelected,
} from "../extensions/oracle/providers/chatgpt.ts";
import {
  canonicalizeGrokUrl,
  classifyPageReadiness,
  extractChatGptConversation,
  isGrokStopLabel,
  isSendAccepted,
  isTurnComplete,
  sanitizeArtifactName,
  waitUntil,
} from "../extensions/oracle/providers/common.ts";
import { GROK_MODE_LABEL } from "../extensions/oracle/providers/grok.ts";

test("provider conversation URL helpers parse ChatGPT and strip Grok ?rid= query noise", () => {
  assert.deepEqual(extractChatGptConversation("https://chatgpt.com/c/69e6a8a5-f574-83e7-b58a-74ba1f8fc50d?ref=home"), {
    chatUrl: "https://chatgpt.com/c/69e6a8a5-f574-83e7-b58a-74ba1f8fc50d",
    conversationId: "69e6a8a5-f574-83e7-b58a-74ba1f8fc50d",
  });
  assert.deepEqual(extractChatGptConversation("https://chatgpt.com/"), {
    chatUrl: "https://chatgpt.com/",
  });

  assert.deepEqual(
    canonicalizeGrokUrl("https://grok.com/c/75605147-b547-4a47-98b0-0b557ff83bc7?rid=8e7ff1ea-7f33-4a94-90ea-8c28a5b3eb66"),
    {
      chatUrl: "https://grok.com/c/75605147-b547-4a47-98b0-0b557ff83bc7",
      conversationId: "75605147-b547-4a47-98b0-0b557ff83bc7",
    },
  );
  assert.deepEqual(canonicalizeGrokUrl("https://grok.com/?rid=abc"), {
    chatUrl: "https://grok.com/",
  });
});

test("sanitizeArtifactName prevents path traversal and deduplicates repeated names", () => {
  const used = new Set<string>();
  assert.equal(sanitizeArtifactName("../../etc/passwd", 0, used), "passwd");
  assert.equal(sanitizeArtifactName("report.md", 1, used), "report.md");
  assert.equal(sanitizeArtifactName("report.md", 2, used), "report-2.md");
  assert.equal(sanitizeArtifactName("report.md", 3, used), "report-3.md");
  assert.equal(sanitizeArtifactName("...", 4, used), "artifact-5.bin");
});

test("ChatGPT slider step table and Grok mode labels cover all supported options", () => {
  assert.deepEqual(CHATGPT_TIER_STEP, {
    instant: 0,
    medium: 1,
    high: 2,
    extra_high: 3,
    pro: 4,
  });
  assert.deepEqual(GROK_MODE_LABEL, {
    auto: "Auto",
    fast: "Fast",
    expert: "Expert",
    build: "Build",
    heavy: "Heavy",
  });
});

test("waitUntil retries transient navigation errors and fails fast on non-transient errors", async () => {
  let transientCalls = 0;
  const recovered = await waitUntil(
    async () => {
      transientCalls += 1;
      if (transientCalls < 3) {
        throw new Error("Execution context was destroyed, most likely because of a navigation");
      }
      return "ok";
    },
    { timeoutMs: 2_000, pollMs: 10, description: "transient recovery" },
  );
  assert.equal(recovered, "ok");
  assert.equal(transientCalls, 3);

  let fatalCalls = 0;
  const started = Date.now();
  await assert.rejects(
    () =>
      waitUntil(
        async () => {
          fatalCalls += 1;
          throw new Error("ChatGPT rejected archive upload: file too large");
        },
        { timeoutMs: 10_000, pollMs: 200, description: "fatal rejection" },
      ),
    /ChatGPT rejected archive upload/,
  );
  assert.equal(fatalCalls, 1);
  assert.ok(Date.now() - started < 1_000, "non-transient error must fail fast without waiting for timeout");
});

test("follow-up send acceptance, artifact-only completion, and Grok stop label matching", () => {
  // Follow-up job already on /c/<id> must NOT accept a no-op send click just because URL matches /c/.
  assert.equal(
    isSendAccepted({
      isFollowUp: true,
      preSendUrl: "https://chatgpt.com/c/abc123",
      currentUrl: "https://chatgpt.com/c/abc123",
      isGenerating: false,
      hasNewTurn: false,
    }),
    false,
  );
  assert.equal(
    isSendAccepted({
      isFollowUp: true,
      preSendUrl: "https://chatgpt.com/c/abc123",
      currentUrl: "https://chatgpt.com/c/abc123",
      isGenerating: true,
      hasNewTurn: false,
    }),
    true,
  );
  assert.equal(
    isSendAccepted({
      isFollowUp: false,
      preSendUrl: "https://chatgpt.com/",
      currentUrl: "https://chatgpt.com/c/new999",
      isGenerating: false,
      hasNewTurn: false,
    }),
    true,
  );

  // Artifact-only responses (empty markdown text + assistant artifact) complete cleanly.
  assert.equal(
    isTurnComplete({
      isGenerating: false,
      hasNewTurn: true,
      copyReady: true,
      latestText: "",
      latestArtifactCount: 1,
    }),
    true,
  );
  assert.equal(
    isTurnComplete({
      isGenerating: false,
      hasNewTurn: true,
      copyReady: true,
      latestText: "",
      latestArtifactCount: 0,
    }),
    false,
  );
  assert.equal(
    isTurnComplete({
      isGenerating: true,
      hasNewTurn: true,
      copyReady: true,
      latestText: "partial",
      latestArtifactCount: 1,
    }),
    false,
  );
  // Partial text accompanied by a response error banner must NEVER count as clean completion.
  assert.equal(
    isTurnComplete({
      isGenerating: false,
      hasNewTurn: true,
      copyReady: true,
      latestText: "partial answer before disconnect",
      latestArtifactCount: 0,
      errorBanner: "Something went wrong",
    }),
    false,
  );

  // Shared Grok stop-button pattern covers current "Stop model response" label as well as "Stop" / "Stop generating".
  assert.equal(isGrokStopLabel("Stop model response"), true);
  assert.equal(isGrokStopLabel("Stop generating"), true);
  assert.equal(isGrokStopLabel("Stop"), true);
  assert.equal(isGrokStopLabel("Copy response"), false);
});

test("ChatGPT slider verification rejects missing slider, unknown ranges, missing announcements, and mismatches", () => {
  assert.throws(
    () => verifyChatGptSliderBounds({ found: false, min: null, max: null, now: null }, "instant"),
    /not found/i,
  );
  assert.throws(
    () => verifyChatGptSliderBounds({ found: true, min: null, max: 4, now: 0 }, "instant"),
    /missing ARIA numeric bounds/i,
  );
  assert.throws(
    () => verifyChatGptSliderBounds({ found: true, min: 0, max: 2, now: 0, announcement: "Medium, 2 of 3" }, "instant"),
    /unsupported.*0\.\.2/i,
  );
  assert.throws(
    () => verifyChatGptSliderBounds({ found: true, min: 0, max: 5, now: 4, announcement: "Sol, 5 of 6" }, "pro"),
    /unsupported.*0\.\.5/i,
  );
  assert.throws(
    () => verifyChatGptSliderSelected({ found: true, min: 0, max: 4, now: 4 }, "pro"),
    /no accessible tier announcement/i,
  );
  assert.throws(
    () => verifyChatGptSliderSelected({ found: true, min: 0, max: 4, now: 4, announcement: "Instant, 1 of 5" }, "pro"),
    /announcement mismatch/i,
  );
  assert.doesNotThrow(() =>
    verifyChatGptSliderSelected({ found: true, min: 0, max: 4, now: 4, announcement: "Pro, 5 of 5" }, "pro"),
  );
});

test("classifyPageReadiness distinguishes ready, login_required, challenge, outage, and loading", () => {
  assert.equal(
    classifyPageReadiness({ authenticated: true, bodyText: "Ask anything", hasComposer: true, hasModelButton: true }),
    "ready",
  );
  // Authenticated thread whose conversation text mentions Cloudflare/captcha is still "ready", not a challenge.
  assert.equal(
    classifyPageReadiness({
      authenticated: true,
      bodyText: "User: debug Cloudflare captcha verification error in our Worker",
      hasComposer: true,
      hasModelButton: true,
    }),
    "ready",
  );
  assert.equal(
    classifyPageReadiness({ authenticated: false, authReason: "login_required", bodyText: "Log in", hasComposer: false, hasModelButton: false }),
    "login_required",
  );
  assert.equal(
    classifyPageReadiness({ authenticated: false, bodyText: "Just a moment... Verify you are human", hasComposer: false, hasModelButton: false }),
    "challenge",
  );
  assert.equal(
    classifyPageReadiness({ authenticated: false, bodyText: "502 Bad Gateway", hasComposer: false, hasModelButton: false }),
    "outage",
  );
  assert.equal(
    classifyPageReadiness({ authenticated: true, bodyText: "Loading workspace...", hasComposer: false, hasModelButton: false }),
    "loading",
  );
});

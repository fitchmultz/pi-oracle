import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BrowserSession, type ExecOptions } from "../../extensions/oracle/browser.ts";
import { DEFAULT_ORACLE_CONFIG } from "../../extensions/oracle/config.ts";
import type { OracleJob } from "../../extensions/oracle/jobs.ts";
import {
  CHATGPT_TIER_STEP,
  chatgptDriver,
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
import {
  GROK_MODE_LABEL,
  grokDriver,
  isGrokStopLabel,
} from "../../extensions/oracle/providers/grok.ts";

await test("provider conversation URL helpers parse ChatGPT and strip Grok ?rid= query noise", () => {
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
});

await test("conversation URLs must belong to the provider's HTTPS origin", () => {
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
      assert.equal(parse(url), undefined);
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

await test("ChatGPT slider step table and Grok mode labels cover all supported options", () => {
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
  assert.ok(
    Date.now() - started < 1_000,
    "non-transient error must fail fast without waiting for timeout",
  );
});

await test("follow-up send acceptance, artifact-only completion, and Grok stop label matching", () => {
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

  assert.equal(isGrokStopLabel("Stop model response"), true);
  assert.equal(isGrokStopLabel("Stop generating"), true);
  assert.equal(isGrokStopLabel("Stop"), true);
  assert.equal(isGrokStopLabel("Copy response"), false);
});

await test("ChatGPT slider verification rejects missing slider, unknown ranges, missing announcements, and mismatches", () => {
  assert.throws(
    () => verifyChatGptSliderBounds({ found: false, min: null, max: null, now: null }, "instant"),
    /not found/i,
  );
  assert.throws(
    () => verifyChatGptSliderBounds({ found: true, min: null, max: 4, now: 0 }, "instant"),
    /missing ARIA numeric bounds/i,
  );
  assert.throws(
    () =>
      verifyChatGptSliderBounds(
        { found: true, min: 0, max: 2, now: 0, announcement: "Medium, 2 of 3" },
        "instant",
      ),
    /unsupported.*0\.\.2/i,
  );
  assert.throws(
    () =>
      verifyChatGptSliderBounds(
        { found: true, min: 0, max: 5, now: 4, announcement: "Sol, 5 of 6" },
        "pro",
      ),
    /unsupported.*0\.\.5/i,
  );
  assert.throws(
    () => verifyChatGptSliderSelected({ found: true, min: 0, max: 4, now: 4 }, "pro"),
    /no accessible tier announcement/i,
  );
  assert.throws(
    () =>
      verifyChatGptSliderSelected(
        { found: true, min: 0, max: 4, now: 4, announcement: "Instant, 1 of 5" },
        "pro",
      ),
    /announcement mismatch/i,
  );
  assert.throws(
    () =>
      verifyChatGptSliderSelected(
        { found: true, min: 0, max: 4, now: 2, announcement: "Extra high, 4 of 5" },
        "high",
      ),
    /announcement mismatch/i,
  );
  assert.doesNotThrow(() =>
    verifyChatGptSliderSelected(
      { found: true, min: 0, max: 4, now: 4, announcement: "Pro, 5 of 5" },
      "pro",
    ),
  );
});

await test("classifyPageReadiness distinguishes ready, login_required, challenge, outage, and loading", () => {
  assert.equal(
    classifyPageReadiness({
      authenticated: true,
      bodyText: "Ask anything",
      hasComposer: true,
      hasModelButton: true,
    }),
    "ready",
  );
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
    classifyPageReadiness({
      authenticated: false,
      authReason: "login_required",
      bodyText: "Log in",
      hasComposer: false,
      hasModelButton: false,
    }),
    "login_required",
  );
  assert.equal(
    classifyPageReadiness({
      authenticated: false,
      authReason: "redirected",
      url: "https://auth.openai.com/log-in",
      bodyText: "Welcome back",
      hasComposer: false,
      hasModelButton: false,
    }),
    "login_required",
  );
  assert.equal(
    classifyPageReadiness({
      authenticated: false,
      authReason: "redirected",
      url: "about:blank",
      bodyText: "",
      hasComposer: false,
      hasModelButton: false,
    }),
    "loading",
  );
  assert.equal(
    classifyPageReadiness({
      authenticated: false,
      bodyText: "Just a moment... Verify you are human",
      hasComposer: false,
      hasModelButton: false,
    }),
    "challenge",
  );
  assert.equal(
    classifyPageReadiness({
      authenticated: false,
      bodyText: "502 Bad Gateway",
      hasComposer: false,
      hasModelButton: false,
    }),
    "outage",
  );
  assert.equal(
    classifyPageReadiness({
      authenticated: true,
      bodyText: "Loading workspace...",
      hasComposer: false,
      hasModelButton: false,
    }),
    "loading",
  );

  assert.match(
    detectUploadErrorText({
      formText: "context.tar.zst\nCould not upload context.tar.zst",
      newAlerts: [],
    }) ?? "",
    /Could not upload/i,
  );
  assert.match(
    detectUploadErrorText({
      formText:
        "Failed upload: Please ensure your network settings allow access to this site (files.oaiusercontent.com)",
      newAlerts: [],
    }) ?? "",
    /files\.oaiusercontent\.com/i,
  );
  assert.match(
    detectUploadErrorText({ formText: "context.tar.zst", newAlerts: ["Unable to upload file"] }) ??
      "",
    /Unable to upload/i,
  );
  assert.equal(
    detectUploadErrorText({ formText: "context.tar.zst\nAsk anything", newAlerts: [] }),
    undefined,
  );
});

await test(
  "provider drivers read completed turns through real Chromium DOM",
  { timeout: 60_000 },
  async (t) => {
    await using cleanup = new AsyncDisposableStack();
    const root = await mkdtemp(join(tmpdir(), "oracle-dom-"));
    cleanup.defer(() => rm(root, { recursive: true, force: true }));
    const homeDir = join(root, "home");
    const dataDir = join(root, "data");
    const sockDir = await mkdtemp(join(process.platform === "win32" ? tmpdir() : "/tmp", "ora-d-"));
    cleanup.defer(() => rm(sockDir, { recursive: true, force: true }));
    await mkdir(homeDir, { recursive: true });
    await mkdir(dataDir, { recursive: true });

    const oldEnv = {
      HOME: process.env["HOME"],
      USERPROFILE: process.env["USERPROFILE"],
      PI_ORACLE_DATA_DIR: process.env["PI_ORACLE_DATA_DIR"],
      AGENT_BROWSER_SOCKET_DIR: process.env["AGENT_BROWSER_SOCKET_DIR"],
    };
    cleanup.defer(() => {
      for (const [k, v] of Object.entries(oldEnv)) {
        if (v === undefined) {
          delete process.env[k];
        } else {
          process.env[k] = v;
        }
      }
    });
    Object.assign(process.env, {
      HOME: homeDir,
      USERPROFILE: homeDir,
      PI_ORACLE_DATA_DIR: dataDir,
      AGENT_BROWSER_SOCKET_DIR: sockDir,
    });

    class FixtureSession extends BrowserSession {
      html = "";
      override open(_url: string, opts?: ExecOptions) {
        return super.open(`data:text/html,${encodeURIComponent(this.html)}`, opts);
      }
      override evalJson(js: string, opts?: ExecOptions): Promise<unknown> {
        return super.evalJson(
          js.includes("const authenticated = ") ? "({ authenticated: true })" : js,
          opts,
        );
      }
    }
    // The Ubuntu runner ships standalone Chromium alongside Google Chrome.
    // Use that build for the DOM fixture rather than the system browser wrapper.
    // https://github.com/actions/runner-images/blob/main/images/ubuntu/scripts/build/install-google-chrome.sh
    const session = new FixtureSession(`oracle-fixture-${randomUUID().slice(0, 8)}`, {
      executablePath:
        process.platform === "linux" && process.env["GITHUB_ACTIONS"] === "true"
          ? "/usr/bin/chromium"
          : undefined,
    });
    cleanup.defer(() => session.close());
    try {
      await session.open("");
    } catch (error) {
      if (
        error instanceof Error &&
        process.env["CI"] !== "true" &&
        /no compatible browser|chrome.*not found|no chrome/i.test(error.message)
      ) {
        t.skip(error.message);
        return;
      }
      throw error;
    }
    const markdown =
      '<div class="prose"><div class="markdown">First block</div></div><div class="markdown">Second block</div>';
    const copyButton = '<button aria-label="Copy"></button>';
    const run = (
      provider: "chatgpt" | "grok",
      html: string,
      completionTimeoutMs = 750,
      pollMs = 30,
    ) => {
      session.html = html;
      return (provider === "chatgpt" ? chatgptDriver : grokDriver).run({
        session,
        job: {
          id: "turn-fixture",
          provider,
          status: "running",
          phase: "awaiting_response",
          tier: "instant",
          mode: "auto",
          cwd: root,
          promptPath: join(root, "prompt"),
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          responsePath: join(root, "response"),
          workerLogPath: join(root, "log"),
          artifactsDir: join(root, "artifacts"),
          artifacts: [],
          artifactsCapture: false,
          browserConfig: DEFAULT_ORACLE_CONFIG.browser,
          workerConfig: { ...DEFAULT_ORACLE_CONFIG.worker, pollMs, completionTimeoutMs },
        },
        prompt: "Test prompt",
        artifactsDir: join(root, "artifacts"),
        signal: AbortSignal.timeout(7_000),
        log: async () => undefined,
        onPhase: async () => undefined,
        onArchiveUploaded: async () => undefined,
        onConversation: async () => undefined,
      });
    };
    const chatHtml = (assistant: string, { sidebar = "", user = "", copy = true } = {}) => `
    <nav>${sidebar}</nav><main>
      <button aria-label="Select ChatGPT model" onclick="document.querySelector('#slider').hidden = false">Model</button>
      <div id="slider" hidden><div data-radix-popper-content-wrapper><div role="slider" aria-valuemin="0"
        aria-valuemax="4" aria-valuenow="0" aria-valuetext="Instant"></div></div></div>
      <script>document.onkeydown = (event) => { if (event.key === "Escape") document.querySelector("#slider").remove(); };</script>
      <div id="prompt-textarea" contenteditable="true"></div>
      <button data-testid="send-button" onclick="document.querySelector('#reply').append(document.querySelector('#turn').content.cloneNode(true))">Send</button>
      <div id="reply"></div>
      <template id="turn">
        <div data-turn-key="user"><div>Test prompt</div>${user}</div>
        <div data-turn-key="assistant"><div data-final-response><h4 data-conversation-role="assistant">ChatGPT said:</h4>
          <div data-response-body>${assistant}</div></div>${copy ? copyButton : ""}</div>
      </template>
    </main>`;
    await t.test("ChatGPT ignores sidebar titles when checking generation", async () => {
      const result = await run(
        "chatgpt",
        chatHtml("Done", { sidebar: "<button>How to stop a timer</button>" }),
      );
      assert.equal(result.responseText, "Done");
    });
    await t.test("ChatGPT cannot complete with only the user's copy control", async () => {
      await assert.rejects(
        run("chatgpt", chatHtml("Partial answer", { user: copyButton, copy: false }), 150, 20),
        /waiting for ChatGPT response completion/,
      );
    });
    await t.test("ChatGPT reads all markdown blocks once", async () => {
      const result = await run("chatgpt", chatHtml(markdown));
      assert.equal(result.responseText, "First block\n\nSecond block");
    });
    await t.test("Grok reads all markdown blocks once", async () => {
      const result = await run(
        "grok",
        `
      <button aria-label="Model: Auto">Auto</button><textarea aria-label="Message Grok"></textarea>
      <button aria-label="Submit" onclick="document.body.append(document.querySelector('#turn').content.cloneNode(true))">Send</button>
      <template id="turn"><div id="response-1"><div data-testid="assistant-message" class="prose"><span>Grok</span>${markdown}</div>
        <button aria-label="Copy response"></button></div></template>
    `,
      );
      assert.equal(result.responseText, "First block\n\nSecond block");
    });
  },
);

await test("ChatGPT and Grok drivers preserve completed response with warnings when artifact capture throws", async (t) => {
  const prevBin = process.env["PI_ORACLE_AGENT_BROWSER_BIN"];
  t.after(() => {
    if (prevBin === undefined) {
      delete process.env["PI_ORACLE_AGENT_BROWSER_BIN"];
    } else {
      process.env["PI_ORACLE_AGENT_BROWSER_BIN"] = prevBin;
    }
  });
  process.env["PI_ORACLE_AGENT_BROWSER_BIN"] = "/usr/bin/true";

  const baseJob = (provider: "chatgpt" | "grok", chatUrl: string): OracleJob => ({
    id: "job-artifact-fallback",
    provider,
    tier: provider === "chatgpt" ? "instant" : undefined,
    mode: provider === "grok" ? "auto" : undefined,
    status: "running",
    phase: "awaiting_response",
    cwd: "/tmp",
    promptPath: "/tmp/prompt.md",
    chatUrl,
    artifactsCapture: true,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    responsePath: "/tmp/response.md",
    workerLogPath: "/tmp/worker.log",
    artifactsDir: "/tmp/artifacts",
    artifacts: [],
    workerConfig: { ...DEFAULT_ORACLE_CONFIG.worker, pollMs: 10 },
    browserConfig: DEFAULT_ORACLE_CONFIG.browser,
  });

  const fixtureSession = (
    name: string,
    url: string,
    click: (selector: string) => void,
    evaluate: (js: string) => unknown,
  ) => {
    const session = new BrowserSession(name);
    t.mock.method(session, "open", async () => "");
    t.mock.method(session, "click", async (selector: string) => click(selector));
    t.mock.method(session, "press", async () => undefined);
    t.mock.method(session, "evalRaw", async () => "");
    t.mock.method(session, "getUrl", async () => url);
    t.mock.method(session, "evalJson", async (js: string) => {
      if (js.includes("hasModelButton")) {
        return { url, bodyText: "Ask anything", hasComposer: true, hasModelButton: true };
      }
      return evaluate(js);
    });
    return session;
  };

  let chatGptSent = false;
  const chatGptSession = fixtureSession(
    "test-chatgpt",
    "https://chatgpt.com/c/conv-1",
    (selector) => {
      if (selector.includes("send-button")) {
        chatGptSent = true;
      }
    },
    (js) => {
      if (js.includes("waiting_for_session")) {
        return { authenticated: true, accountHint: "test@example.com" };
      }
      if (js.includes('role="slider"')) {
        return { found: true, min: 0, max: 4, now: 0, announcement: "Instant, 1 of 5" };
      }
      if (js.includes("send-button")) {
        return { selector: 'button[data-testid="send-button"]' };
      }
      if (js.includes("latestArtifactCount")) {
        return {
          url: "https://chatgpt.com/c/conv-1",
          isGenerating: false,
          headingCount: chatGptSent ? 1 : 0,
          copyCount: chatGptSent ? 1 : 0,
          latestText: chatGptSent ? "Completed ChatGPT answer" : "",
          latestArtifactCount: 0,
        };
      }
      if (js.includes("headingCount")) {
        return { headingCount: 0, copyCount: 0, alertCount: 0 };
      }
      if (js.includes("a[download]") || js.includes("candidate")) {
        throw new Error("Execution context was destroyed");
      }
      return { ok: true };
    },
  );

  const chatResult = await chatgptDriver.run({
    job: baseJob("chatgpt", "https://chatgpt.com/c/conv-1"),
    prompt: "Give a concise answer",
    session: chatGptSession,
    artifactsDir: "/tmp/artifacts",
    signal: new AbortController().signal,
    log: async () => undefined,
    onPhase: async () => undefined,
    onArchiveUploaded: async () => undefined,
    onConversation: async () => undefined,
  });
  assert.equal(chatResult.responseText, "Completed ChatGPT answer");
  assert.deepEqual(chatResult.artifacts, []);
  assert.ok(
    chatResult.artifactWarnings?.some((w) => /Execution context was destroyed/.test(w)) === true,
  );

  let grokSent = false;
  const grokSession = fixtureSession(
    "test-grok",
    "https://grok.com/c/grok-1",
    (selector) => {
      if (selector.includes("Submit")) {
        grokSent = true;
      }
    },
    (js) => {
      if (js.includes("waiting_for_session")) {
        return { authenticated: true, accountHint: "Account menu" };
      }
      if (js.includes('button[aria-label^="Model:"]')) {
        return { label: "Model: Auto" };
      }
      if (js.includes('aria-label="Submit"')) {
        return { selector: 'button[aria-label="Submit"]' };
      }
      if (js.includes("latestCopyReady")) {
        return {
          url: "https://grok.com/c/grok-1",
          isGenerating: false,
          responseCount: grokSent ? 1 : 0,
          latestCopyReady: grokSent,
          latestText: grokSent ? "Completed Grok answer" : "",
          latestArtifactCount: 0,
        };
      }
      if (js.includes("responseCount")) {
        return { responseCount: 0, alertCount: 0 };
      }
      if (js.includes("a[download]") || js.includes("candidate")) {
        throw new Error("Target page closed");
      }
      return { ok: true };
    },
  );

  const grokResult = await grokDriver.run({
    job: baseJob("grok", "https://grok.com/c/grok-1"),
    prompt: "Give a concise answer",
    session: grokSession,
    artifactsDir: "/tmp/artifacts",
    signal: new AbortController().signal,
    log: async () => undefined,
    onPhase: async () => undefined,
    onArchiveUploaded: async () => undefined,
    onConversation: async () => undefined,
  });
  assert.equal(grokResult.responseText, "Completed Grok answer");
  assert.deepEqual(grokResult.artifacts, []);
  assert.ok(grokResult.artifactWarnings?.some((w) => /Target page closed/.test(w)) === true);
});

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { BrowserSession, type ExecOptions } from "../../extensions/oracle/browser.ts";
import { DEFAULT_ORACLE_CONFIG } from "../../extensions/oracle/config.ts";
import { chatgptDriver } from "../../extensions/oracle/providers/chatgpt.ts";
import { grokDriver } from "../../extensions/oracle/providers/grok.ts";
import { setTestEnv, testDir } from "../support.ts";

await test(
  "provider drivers read completed turns through real Chromium DOM",
  { timeout: 60_000 },
  async (t) => {
    const root = await testDir(t, "oracle-dom-");
    const homeDir = join(root, "home");
    const dataDir = join(root, "data");
    // Keep socket paths short on POSIX so Unix domain sun_path stays within OS limits.
    const sockDir = await mkdtemp(join(process.platform === "win32" ? tmpdir() : "/tmp", "ora-d-"));
    t.after(() => rm(sockDir, { recursive: true, force: true }));
    await mkdir(homeDir, { recursive: true });
    await mkdir(dataDir, { recursive: true });

    setTestEnv(t, "HOME", homeDir);
    setTestEnv(t, "USERPROFILE", homeDir);
    setTestEnv(t, "PI_ORACLE_DATA_DIR", dataDir);
    setTestEnv(t, "AGENT_BROWSER_SOCKET_DIR", sockDir);

    class FixtureSession extends BrowserSession {
      html = "";
      capturing = false;
      override open(_url: string, opts?: ExecOptions) {
        return super.open(`data:text/html,${encodeURIComponent(this.html)}`, opts);
      }
      override async evalJson(js: string, opts?: ExecOptions): Promise<unknown> {
        if (this.capturing) {
          throw new Error("Target page closed");
        }
        const value = await super.evalJson(js, opts);
        // Offline data URLs cannot satisfy either provider's origin check.
        return typeof value === "object" &&
          value !== null &&
          "reason" in value &&
          value.reason === "redirected"
          ? { authenticated: true }
          : value;
      }
    }

    const executablePath =
      process.platform === "linux" && process.env["GITHUB_ACTIONS"] === "true"
        ? "/usr/bin/chromium"
        : undefined;
    if (executablePath !== undefined) {
      // Load Chromium from the runner's cold disk outside agent-browser's 30s CDP deadline.
      // https://github.com/webdriverio/expect-webdriverio/pull/2425
      const start = performance.now();
      await promisify(execFile)(
        executablePath,
        [
          "--headless",
          "--no-sandbox",
          "--disable-gpu",
          `--user-data-dir=${join(root, "warmup")}`,
          "--dump-dom",
          "about:blank",
        ],
        { signal: t.signal },
      );
      t.diagnostic(`Chromium cold start: ${Math.round(performance.now() - start)}ms`);
    }
    const session = new FixtureSession(`oracle-fixture-${randomUUID().slice(0, 8)}`, {
      executablePath,
    });

    let opened = false;
    try {
      try {
        const start = performance.now();
        await session.open("", { signal: t.signal });
        opened = true;
        t.diagnostic(`Oracle browser open: ${Math.round(performance.now() - start)}ms`);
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
        session.capturing = false;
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
            artifactsCapture: true,
            browserConfig: DEFAULT_ORACLE_CONFIG.browser,
            workerConfig: { ...DEFAULT_ORACLE_CONFIG.worker, pollMs, completionTimeoutMs },
          },
          prompt: "Test prompt",
          artifactsDir: join(root, "artifacts"),
          signal: t.signal,
          log: async () => undefined,
          onPhase: async (phase) => {
            session.capturing = phase === "downloading_artifacts";
          },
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

      await t.test(
        "ChatGPT ignores sidebar stop text and keeps the whole reply when capture fails",
        async () => {
          const result = await run(
            "chatgpt",
            chatHtml(markdown, { sidebar: "<button>How to stop a timer</button>" }),
          );
          assert.equal(result.responseText, "First block\n\nSecond block");
          assert.deepEqual(result.artifacts, []);
          assert.match(result.artifactWarnings?.join("\n") ?? "", /Target page closed/);
        },
      );

      await t.test("ChatGPT cannot complete with only the user's copy control", async () => {
        await assert.rejects(
          run("chatgpt", chatHtml("Partial answer", { user: copyButton, copy: false }), 150, 20),
          /waiting for ChatGPT response completion/,
        );
      });

      await t.test("Grok keeps the whole reply when capture fails", async () => {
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
        assert.deepEqual(result.artifacts, []);
        assert.match(result.artifactWarnings?.join("\n") ?? "", /Target page closed/);
      });
    } finally {
      if (opened) {
        await session.close();
      } else {
        await session.close().catch(() => undefined);
      }
    }
  },
);

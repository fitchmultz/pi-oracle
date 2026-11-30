import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { probeProviderAuthInPage } from "../auth.ts";
import type { BrowserSession } from "../browser.ts";
import type { ChatGptTier } from "../config.ts";
import {
  DEFAULT_UI_WAIT_MS,
  UPLOAD_TIMEOUT_MS,
  extractChatGptConversation,
  isSendAccepted,
  isTurnComplete,
  sanitizeArtifactName,
  sha256File,
  waitForPageFn,
  waitUntil,
} from "./common.ts";
import type { DownloadedArtifact, ProviderDriver, ProviderRunContext, ProviderRunResult } from "./types.ts";

export const CHATGPT_TIER_STEP: Readonly<Record<ChatGptTier, number>> = Object.freeze({
  instant: 0,
  medium: 1,
  high: 2,
  extra_high: 3,
  pro: 4,
});

interface ChatGptBaseline {
  headingCount: number;
  copyCount: number;
}

interface ChatGptSliderState {
  found: boolean;
  min: number;
  max: number;
  now: number;
  valueText?: string;
}

interface ChatGptTurnSnapshot {
  url: string;
  headingCount: number;
  copyCount: number;
  isGenerating: boolean;
  latestText: string;
  latestArtifactCount: number;
  errorBanner?: string;
}

async function readBaseline(session: BrowserSession, signal: AbortSignal): Promise<ChatGptBaseline> {
  return session.evalJson<ChatGptBaseline>(
    `(() => {
      const headings = Array.from(document.querySelectorAll('h1, h2, h3, h4, h5, h6, [role="heading"]')).filter((el) =>
        /^ChatGPT said:/i.test((el.textContent || "").trim())
      );
      const copies = document.querySelectorAll('button[aria-label="Copy"]');
      return JSON.stringify({
        headingCount: headings.length,
        copyCount: copies.length,
      });
    })()`,
    { signal },
  );
}

async function selectChatGptTier(
  session: BrowserSession,
  tier: ChatGptTier,
  signal: AbortSignal,
  log: (line: string) => Promise<void>,
): Promise<void> {
  const targetStep = CHATGPT_TIER_STEP[tier];
  const modelBtnSelector = 'button[aria-label="Select ChatGPT model"]';

  await waitForPageFn(
    session,
    `(() => { const b = document.querySelector('button[aria-label="Select ChatGPT model"]'); return Boolean(b && !b.disabled && b.offsetParent !== null); })()`,
    { signal },
  );

  await session.click(modelBtnSelector, { signal });
  await waitForPageFn(
    session,
    `Boolean(document.querySelector('[data-radix-popper-content-wrapper] [role="slider"], [role="slider"]'))`,
    { signal },
  );
  const sliderState = await session.evalJson<ChatGptSliderState>(
    `(() => {
      const slider = document.querySelector('[data-radix-popper-content-wrapper] [role="slider"], [role="slider"]');
      if (!slider) return JSON.stringify({ found: false, min: 0, max: 0, now: 0 });
      return JSON.stringify({
        found: true,
        min: Number(slider.getAttribute("aria-valuemin") ?? "0"),
        max: Number(slider.getAttribute("aria-valuemax") ?? "4"),
        now: Number(slider.getAttribute("aria-valuenow") ?? "0"),
        valueText: slider.getAttribute("aria-valuetext") || undefined,
      });
    })()`,
    { signal },
  );

  if (targetStep < sliderState.min || targetStep > sliderState.max) {
    await session.press("Escape", { signal }).catch(() => undefined);
    throw new Error(
      `ChatGPT tier "${tier}" (step ${targetStep}) is unavailable on this account (slider range ${sliderState.min}..${sliderState.max}).`,
    );
  }

  let current = sliderState.now;
  if (current !== targetStep) {
    // Focus the Radix slider thumb and step with native Arrow keys so React state updates reliably.
    await session.evalRaw(
      `(() => {
        const slider = document.querySelector('[data-radix-popper-content-wrapper] [role="slider"], [role="slider"]');
        if (slider instanceof HTMLElement) slider.focus();
      })()`,
      { signal },
    );

    const key = targetStep > current ? "ArrowRight" : "ArrowLeft";
    const delta = targetStep > current ? 1 : -1;
    const steps = Math.abs(targetStep - current);
    for (let i = 0; i < steps; i += 1) {
      const expected = current + delta * (i + 1);
      await session.press(key, { signal });
      await waitForPageFn(
        session,
        `Number(document.querySelector('[data-radix-popper-content-wrapper] [role="slider"], [role="slider"]')?.getAttribute("aria-valuenow")) === ${expected}`,
        { signal },
      ).catch(() => undefined);
    }

    const updated = await session.evalJson<ChatGptSliderState>(
      `(() => {
        const slider = document.querySelector('[data-radix-popper-content-wrapper] [role="slider"], [role="slider"]');
        if (!slider) return JSON.stringify({ found: false, min: 0, max: 0, now: 0 });
        return JSON.stringify({
          found: true,
          min: Number(slider.getAttribute("aria-valuemin") ?? "0"),
          max: Number(slider.getAttribute("aria-valuemax") ?? "4"),
          now: Number(slider.getAttribute("aria-valuenow") ?? "0"),
          valueText: slider.getAttribute("aria-valuetext") || undefined,
        });
      })()`,
      { signal },
    );
    current = updated.now;
  }

  await session.press("Escape", { signal }).catch(() => undefined);
  await waitForPageFn(
    session,
    `!document.querySelector('[data-radix-popper-content-wrapper] [role="slider"]')`,
    { signal },
  ).catch(() => undefined);

  if (current !== targetStep) {
    throw new Error(`Failed to select ChatGPT tier "${tier}": slider stayed at step ${current} (expected ${targetStep}).`);
  }
  await log(`Selected ChatGPT tier=${tier} (power slider step ${current}).`);
}

async function uploadArchive(
  session: BrowserSession,
  archivePath: string,
  signal: AbortSignal,
  log: (line: string) => Promise<void>,
): Promise<void> {
  const filename = basename(archivePath);
  const { selector: inputSelector } = await session.evalJson<{ selector: string }>(
    `(() => {
      if (document.querySelector('input[type="file"][aria-label="Attach files"]')) {
        return JSON.stringify({ selector: 'input[type="file"][aria-label="Attach files"]' });
      }
      if (document.querySelector('input[type="file"]:not([accept])')) {
        return JSON.stringify({ selector: 'input[type="file"]:not([accept])' });
      }
      if (document.querySelector('input[type="file"]')) {
        return JSON.stringify({ selector: 'input[type="file"]' });
      }
      return JSON.stringify({ selector: "" });
    })()`,
    { signal },
  );

  if (!inputSelector) {
    throw new Error("Could not find ChatGPT file upload input on page.");
  }

  await log(`Uploading archive ${filename} via ${inputSelector}`);
  await session.upload(inputSelector, archivePath, { signal, timeoutMs: UPLOAD_TIMEOUT_MS });

  await waitUntil<boolean>(
    async () => {
      const ready = await session.evalJson<{ attached: boolean; uploading: boolean; error?: string }>(
        `((name) => {
          const form = document.querySelector("form") || document.body;
          const removeBtn = Array.from(form.querySelectorAll('button[aria-label^="Remove "]')).find((btn) =>
            (btn.getAttribute("aria-label") || "").includes(name)
          );
          const textHasFile = (form.textContent || "").includes(name);
          const progress = Boolean(form.querySelector('[role="progressbar"], [aria-busy="true"]'));
          const errText = Array.from(document.querySelectorAll('[role="alert"]'))
            .map((el) => (el.textContent || "").trim())
            .find((t) => /unable to upload|too large|unsupported|failed/i.test(t));
          return JSON.stringify({
            attached: Boolean(removeBtn || textHasFile),
            uploading: progress,
            error: errText || undefined,
          });
        })(${JSON.stringify(filename)})`,
        { signal },
      );
      if (ready.error) throw new Error(`ChatGPT rejected archive upload: ${ready.error}`);
      return ready.attached && !ready.uploading ? true : undefined;
    },
    { timeoutMs: UPLOAD_TIMEOUT_MS, pollMs: 1_000, signal, description: `ChatGPT archive attachment (${filename})` },
  );
  await log(`Confirmed archive attached: ${filename}`);
}

async function fillAndSendPrompt(
  session: BrowserSession,
  prompt: string,
  signal: AbortSignal,
): Promise<void> {
  // Set multi-line content into ProseMirror reliably via focused insertText / DataTransfer paste fallback.
  const injected = await session.evalJson<{ ok: boolean; reason?: string }>(
    `((text) => {
      const el =
        document.querySelector('#prompt-textarea') ||
        document.querySelector('[aria-label="Ask ChatGPT"]') ||
        document.querySelector('[aria-label="Chat with ChatGPT"]') ||
        document.querySelector('form [contenteditable="true"]');
      if (!(el instanceof HTMLElement)) {
        return JSON.stringify({ ok: false, reason: "composer_not_found" });
      }
      el.focus();
      const sel = window.getSelection();
      if (sel) {
        const range = document.createRange();
        range.selectNodeContents(el);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      // Prefer execCommand insertText so ProseMirror preserves newlines and fires native input events.
      const inserted = document.execCommand("insertText", false, text);
      if (!inserted) {
        el.textContent = text;
        el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
      }
      return JSON.stringify({ ok: (el.innerText || el.textContent || "").trim().length > 0 });
    })(${JSON.stringify(prompt)})`,
    { signal },
  );

  if (!injected.ok) {
    await session.fill('#prompt-textarea', prompt, { signal });
  }

  const sendCandidateExpr = `['button[data-testid="send-button"]','button[aria-label="Send prompt"]','button[aria-label="Send"]','form button[type="submit"]']`;
  await waitForPageFn(
    session,
    `${sendCandidateExpr}.some((s) => { const b = document.querySelector(s); return Boolean(b && !b.disabled && b.offsetParent !== null); })`,
    { signal },
  );
  const { selector: sendSelector } = await session.evalJson<{ selector: string }>(
    `(() => {
      for (const sel of ${sendCandidateExpr}) {
        const btn = document.querySelector(sel);
        if (btn instanceof HTMLButtonElement && !btn.disabled && btn.offsetParent !== null) {
          return JSON.stringify({ selector: sel });
        }
      }
      return JSON.stringify({ selector: "" });
    })()`,
    { signal },
  );
  if (!sendSelector) throw new Error("Could not locate enabled ChatGPT Send button.");

  await session.click(sendSelector, { signal });
}

async function readTurnSnapshot(
  session: BrowserSession,
  baselineHeadings: number,
  signal: AbortSignal,
): Promise<ChatGptTurnSnapshot> {
  return session.evalJson<ChatGptTurnSnapshot>(
    `((baseHeadings) => {
      const headings = Array.from(document.querySelectorAll('h1, h2, h3, h4, h5, h6, [role="heading"]')).filter((el) =>
        /^ChatGPT said:/i.test((el.textContent || "").trim())
      );
      const copies = document.querySelectorAll('button[aria-label="Copy"]');
      const stopBtn = Array.from(document.querySelectorAll("button")).find((btn) => {
        if (btn.offsetParent === null) return false;
        const label = (btn.getAttribute("aria-label") || btn.textContent || "").trim();
        return /stop/i.test(label) || btn.getAttribute("data-testid") === "stop-button";
      });

      let latestText = "";
      let latestArtifactCount = 0;
      if (headings.length > baseHeadings) {
        const lastHeading = headings[headings.length - 1];
        const turnRoot = lastHeading.closest("article") || lastHeading.parentElement;
        const container =
          lastHeading.nextElementSibling ||
          lastHeading.closest("article")?.querySelector('[data-message-author-role="assistant"]') ||
          lastHeading.parentElement;
        if (container instanceof HTMLElement) {
          const md = container.querySelector(".markdown, .prose") || container;
          latestText = (md instanceof HTMLElement ? md.innerText : md.textContent || "").trim();
        }
        if (turnRoot) {
          latestArtifactCount = turnRoot.querySelectorAll('button[aria-label^="Open preview of "]').length;
        }
      }

      const errorEl = Array.from(document.querySelectorAll('[role="alert"], .text-token-text-error'))
        .map((el) => (el.textContent || "").trim())
        .find((t) => /something went wrong|reached your|network error|try again/i.test(t));

      return JSON.stringify({
        url: location.href,
        headingCount: headings.length,
        copyCount: copies.length,
        isGenerating: Boolean(stopBtn),
        latestText,
        latestArtifactCount,
        errorBanner: errorEl || undefined,
      });
    })(${baselineHeadings})`,
    { signal },
  );
}

async function downloadArtifacts(
  session: BrowserSession,
  baselineHeadings: number,
  artifactsDir: string,
  signal: AbortSignal,
  log: (line: string) => Promise<void>,
): Promise<{ artifacts: DownloadedArtifact[]; warnings: string[] }> {
  // Scope artifact discovery strictly to the latest assistant turn so user-turn upload cards are excluded.
  const candidates = await session.evalJson<Array<{ index: number; rawName: string }>>(
    `((baseHeadings) => {
      const headings = Array.from(document.querySelectorAll('h1, h2, h3, h4, h5, h6, [role="heading"]')).filter((el) =>
        /^ChatGPT said:/i.test((el.textContent || "").trim())
      );
      if (headings.length <= baseHeadings) return JSON.stringify([]);
      const lastHeading = headings[headings.length - 1];
      const turnRoot = lastHeading.closest("article") || lastHeading.parentElement;
      if (!turnRoot) return JSON.stringify([]);
      const btns = Array.from(turnRoot.querySelectorAll('button[aria-label^="Open preview of "]'));
      return JSON.stringify(
        btns.map((btn, idx) => {
          btn.setAttribute("data-oracle-preview-idx", String(idx));
          return {
            index: idx,
            rawName: (btn.getAttribute("aria-label") || "").replace(/^Open preview of\\s+/i, "").trim(),
          };
        })
      );
    })(${baselineHeadings})`,
    { signal },
  );

  if (candidates.length === 0) return { artifacts: [], warnings: [] };

  await mkdir(artifactsDir, { recursive: true, mode: 0o700 });
  const usedNames = new Set<string>();
  const artifacts: DownloadedArtifact[] = [];
  const warnings: string[] = [];

  for (let i = 0; i < candidates.length; i += 1) {
    signal.throwIfAborted();
    const candidate = candidates[i]!;
    const safeName = sanitizeArtifactName(candidate.rawName, i, usedNames);
    const destPath = join(artifactsDir, safeName);

    try {
      // Tag the target preview button & reveal its sibling Download button so native agent-browser download clicks it cleanly.
      const { selector: dlSelector } = await session.evalJson<{ selector: string }>(
        `((idx) => {
          const preview = document.querySelector('[data-oracle-preview-idx="' + idx + '"]');
          if (!preview) return JSON.stringify({ selector: "" });
          const wrapper = preview.closest("div") || preview.parentElement;
          const dl = wrapper?.querySelector('button[aria-label="Download file"], a[download]');
          if (dl) {
            dl.setAttribute("data-oracle-dl-idx", String(idx));
            return JSON.stringify({ selector: '[data-oracle-dl-idx="' + idx + '"]' });
          }
          return JSON.stringify({ selector: "" });
        })(${candidate.index})`,
        { signal },
      );

      await session.hover(`[data-oracle-preview-idx="${candidate.index}"]`, { signal }).catch(() => undefined);
      if (!dlSelector) {
        await waitForPageFn(
          session,
          `Boolean(document.querySelector('[data-oracle-preview-idx="${candidate.index}"]')?.closest("div")?.querySelector('button[aria-label="Download file"], a[download]'))`,
          { signal },
        ).catch(() => undefined);
      }

      const finalSelector =
        dlSelector ||
        (await session.evalJson<{ selector: string }>(
          `((idx) => {
            const preview = document.querySelector('[data-oracle-preview-idx="' + idx + '"]');
            const wrapper = preview?.closest("div") || preview?.parentElement;
            const dl = wrapper?.querySelector('button[aria-label="Download file"], a[download]');
            if (!dl) return JSON.stringify({ selector: "" });
            dl.setAttribute("data-oracle-dl-idx", String(idx));
            return JSON.stringify({ selector: '[data-oracle-dl-idx="' + idx + '"]' });
          })(${candidate.index})`,
          { signal },
        )).selector;

      if (!finalSelector) {
        warnings.push(`Could not locate download button for artifact "${safeName}".`);
        continue;
      }

      await session.download(finalSelector, destPath, { signal, timeoutMs: UPLOAD_TIMEOUT_MS });
      if (!existsSync(destPath)) {
        warnings.push(`Download command completed without writing "${safeName}".`);
        continue;
      }
      const { bytes, sha256 } = await sha256File(destPath);
      artifacts.push({ name: safeName, path: destPath, bytes, sha256 });
      await log(`Downloaded artifact ${safeName} (${bytes} bytes).`);
    } catch (error) {
      if (signal.aborted) throw error;
      const msg = error instanceof Error ? error.message : String(error);
      warnings.push(`Failed to download artifact "${safeName}": ${msg}`);
    }
  }

  signal.throwIfAborted();
  return { artifacts, warnings };
}

export const chatgptDriver: ProviderDriver = {
  async run(ctx: ProviderRunContext): Promise<ProviderRunResult> {
    const { job, session, prompt, archivePath, artifactsDir, signal, onPhase, onConversation, onArchiveUploaded, log } =
      ctx;
    const targetUrl = job.chatUrl ?? "https://chatgpt.com/";
    const tier: ChatGptTier = job.tier ?? "pro";

    await onPhase("verifying_auth");
    await log(`Opening ${targetUrl}`);
    await session.open(targetUrl, { signal });

    const auth = await waitUntil(
      async () => {
        const probe = await probeProviderAuthInPage(session, "chatgpt", signal);
        if (probe.authenticated) return probe;
        if (probe.reason === "login_required") return probe;
        return undefined;
      },
      { timeoutMs: DEFAULT_UI_WAIT_MS, pollMs: 1_000, signal, description: "ChatGPT session readiness" },
    );

    if (!auth.authenticated) {
      throw new Error("ChatGPT session is not signed in. Run /oracle-auth chatgpt and retry.");
    }
    await log(`Verified ChatGPT auth (${auth.accountHint ?? "signed in"}).`);

    const baseline = await readBaseline(session, signal);

    await onPhase("selecting_model");
    await selectChatGptTier(session, tier, signal, log);

    if (archivePath) {
      await onPhase("uploading");
      await uploadArchive(session, archivePath, signal, log);
    }

    await onPhase("awaiting_response");
    const preSendUrl = await session.getUrl({ signal }).catch(() => targetUrl);
    await fillAndSendPrompt(session, prompt, signal);
    await log("Prompt submitted to ChatGPT.");

    // Delete local archive only after submission has actually taken effect.
    const isFollowUp = Boolean(job.chatUrl);
    await waitUntil<boolean>(
      async () => {
        const snap = await readTurnSnapshot(session, baseline.headingCount, signal);
        if (
          isSendAccepted({
            isFollowUp,
            preSendUrl,
            currentUrl: snap.url,
            isGenerating: snap.isGenerating,
            hasNewTurn: snap.headingCount > baseline.headingCount,
          })
        ) {
          return true;
        }
        return undefined;
      },
      { timeoutMs: DEFAULT_UI_WAIT_MS, pollMs: 500, signal, description: "ChatGPT prompt submission acknowledgement" },
    );
    await onArchiveUploaded();

    let recordedUrl = job.chatUrl;
    let lastSignature = "";
    let stablePolls = 0;

    const finalSnap = await waitUntil<ChatGptTurnSnapshot>(
      async () => {
        const snap = await readTurnSnapshot(session, baseline.headingCount, signal);
        const conv = extractChatGptConversation(snap.url);
        if (conv.conversationId && conv.chatUrl !== recordedUrl) {
          recordedUrl = conv.chatUrl;
          await onConversation(conv);
        }

        if (snap.errorBanner && !snap.latestText && snap.latestArtifactCount === 0 && !snap.isGenerating) {
          throw new Error(`ChatGPT error: ${snap.errorBanner}`);
        }

        const ready = isTurnComplete({
          isGenerating: snap.isGenerating,
          hasNewTurn: snap.headingCount > baseline.headingCount,
          copyReady: snap.copyCount > baseline.copyCount,
          latestText: snap.latestText,
          latestArtifactCount: snap.latestArtifactCount,
        });
        const signature = `${snap.latestText}\0${snap.latestArtifactCount}`;

        if (ready) {
          if (signature === lastSignature) {
            stablePolls += 1;
            if (stablePolls >= 2) return snap;
          } else {
            lastSignature = signature;
            stablePolls = 1;
          }
        } else {
          lastSignature = signature;
          stablePolls = 0;
        }
        return undefined;
      },
      {
        timeoutMs: job.workerConfig.completionTimeoutMs,
        pollMs: job.workerConfig.pollMs,
        signal,
        description: "ChatGPT response completion",
      },
    );

    const finalConv = extractChatGptConversation(finalSnap.url);
    let artifacts: DownloadedArtifact[] = [];
    let artifactWarnings: string[] = [];

    if (job.artifactsCapture) {
      await onPhase("downloading_artifacts");
      const dl = await downloadArtifacts(session, baseline.headingCount, artifactsDir, signal, log);
      artifacts = dl.artifacts;
      artifactWarnings = dl.warnings;
    }
    signal.throwIfAborted();

    return {
      responseText: finalSnap.latestText,
      chatUrl: finalConv.chatUrl,
      conversationId: finalConv.conversationId,
      artifacts,
      artifactWarnings,
    };
  },
};

export default chatgptDriver;

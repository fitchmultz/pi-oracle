import { mkdir } from "node:fs/promises";
import { basename, join } from "node:path";
import * as v from "valibot";
import { authProbeFields, probeProviderAuthInPage } from "../auth.ts";
import type { BrowserSession } from "../browser.ts";
import type { ChatGptTier } from "../config.ts";
import type { DownloadedArtifact } from "../job-store.ts";
import {
  parsePage,
  parseSelector,
  parseInjection,
  parseAlertCount,
  parseUpload,
  turnFields,
  artifactFields,
  CHATGPT_UPLOAD_TIMEOUT_MS,
  DEFAULT_UI_WAIT_MS,
  READ_TURN_MARKDOWN_JS,
  captureArtifactsOrWarn,
  classifyPageReadiness,
  detectUploadErrorText,
  extractChatGptConversation,
  isSendAccepted,
  isTurnComplete,
  sanitizeArtifactName,
  inspectDownloadedArtifact,
  waitForPageFn,
  waitUntil,
} from "./common.ts";
import type { ProviderDriver, ProviderRunContext, ProviderRunResult } from "./types.ts";

export const CHATGPT_TIER_STEP: Readonly<Record<ChatGptTier, number>> = Object.freeze({
  instant: 0,
  medium: 1,
  high: 2,
  extra_high: 3,
  pro: 4,
});

const CHATGPT_TIER_ANNOUNCEMENT_RE: Readonly<Record<ChatGptTier, RegExp>> = Object.freeze({
  instant: /\binstant\b/i,
  medium: /\b(medium|standard|thinking)\b/i,
  high: /^(?!.*\bextra\s*high\b).*\bhigh\b/is,
  extra_high: /\b(extra\s*high|extended|heavy)\b/i,
  pro: /\bpro\b/i,
});

const parseBaseline = v.parser(
  v.object({
    headingCount: v.number(),
    copyCount: v.number(),
    alertCount: v.number(),
  }),
);
const parseSlider = v.parser(
  v.object({
    found: v.boolean(),
    min: v.nullable(v.number()),
    max: v.nullable(v.number()),
    now: v.nullable(v.number()),
    announcement: v.exactOptional(v.string()),
  }),
);
type ChatGptSliderState = ReturnType<typeof parseSlider>;
const parseCandidates = v.parser(
  v.array(v.object({ ...artifactFields, kind: v.picklist(["preview", "direct"]) })),
);
const parseTurn = v.parser(
  v.object({ ...turnFields, headingCount: v.number(), copyCount: v.number() }),
);
type ChatGptTurnSnapshot = ReturnType<typeof parseTurn>;

function finite(value: number | null): value is number {
  return value !== null && Number.isFinite(value);
}

export function verifyChatGptSliderBounds(
  state: ChatGptSliderState,
  tier: ChatGptTier,
): { min: number; max: number; now: number } {
  if (!state.found) {
    throw new Error(`ChatGPT model power slider not found while selecting tier "${tier}".`);
  }
  if (!finite(state.min) || !finite(state.max) || !finite(state.now)) {
    throw new Error(
      `ChatGPT model power slider reported missing ARIA numeric bounds while selecting tier "${tier}".`,
    );
  }
  // Reject unknown picker variants (e.g. 3-tier 0..2 or 6-tier 0..5) instead of guessing step numbers.
  if (state.min !== 0 || state.max !== 4) {
    throw new Error(
      `Unsupported ChatGPT power slider range ${state.min}..${state.max} (expected 0..4 for 5-tier picker while selecting "${tier}").`,
    );
  }
  if (!Number.isInteger(state.now) || state.now < state.min || state.now > state.max) {
    throw new Error(
      `ChatGPT power slider reported invalid current step ${state.now} (range ${state.min}..${state.max}) while selecting "${tier}".`,
    );
  }
  const targetStep = CHATGPT_TIER_STEP[tier];
  if (targetStep < state.min || targetStep > state.max) {
    throw new Error(
      `ChatGPT tier "${tier}" (step ${targetStep}) is unavailable on this account (slider range ${state.min}..${state.max}).`,
    );
  }
  return { min: state.min, max: state.max, now: state.now };
}

export function verifyChatGptSliderSelected(state: ChatGptSliderState, tier: ChatGptTier): void {
  const bounds = verifyChatGptSliderBounds(state, tier);
  const targetStep = CHATGPT_TIER_STEP[tier];
  if (bounds.now !== targetStep) {
    throw new Error(
      `Failed to select ChatGPT tier "${tier}": slider stayed at step ${bounds.now} (expected ${targetStep}).`,
    );
  }
  const announcement = state.announcement?.trim() ?? "";
  if (announcement === "") {
    throw new Error(
      `ChatGPT tier "${tier}" at step ${targetStep} had no accessible tier announcement.`,
    );
  }
  if (!CHATGPT_TIER_ANNOUNCEMENT_RE[tier].test(announcement)) {
    throw new Error(
      `ChatGPT tier "${tier}" announcement mismatch at step ${targetStep}: got "${announcement}".`,
    );
  }
}

const READ_ASSISTANT_TURNS_JS = `
  const headings = Array.from(document.querySelectorAll('h1, h2, h3, h4, h5, h6, [role="heading"]')).filter((el) =>
    /^ChatGPT said:/i.test((el.textContent || "").trim())
  );
  const assistantTurn = (heading) => heading.closest("[data-turn-key], article") || heading.parentElement;
  const copies = new Set(headings.flatMap((heading) =>
    Array.from(assistantTurn(heading)?.querySelectorAll('button[aria-label="Copy"]') || [])
  ));`;

async function readBaseline(
  session: BrowserSession,
  signal: AbortSignal,
): Promise<ReturnType<typeof parseBaseline>> {
  return session.evalDecoded(
    `(() => {
      ${READ_ASSISTANT_TURNS_JS}
      const alerts = Array.from(document.querySelectorAll('[role="alert"], .text-token-text-error'))
        .map((el) => (el.textContent || "").trim())
        .filter((t) => /something went wrong|reached your|network error|try again|error generating/i.test(t));
      return JSON.stringify({
        headingCount: headings.length,
        copyCount: copies.size,
        alertCount: alerts.length,
      });
    })()`,
    parseBaseline,
    { signal },
  );
}

const SLIDER_SELECTOR = '[data-radix-popper-content-wrapper] [role="slider"]';

const READ_SLIDER_STATE_JS = `(() => {
  const slider = document.querySelector('${SLIDER_SELECTOR}');
  if (!slider) return JSON.stringify({ found: false, min: null, max: null, now: null });
  const parseAttr = (name) => {
    const raw = slider.getAttribute(name);
    if (raw === null || raw.trim() === "") return null;
    const num = Number(raw);
    return Number.isFinite(num) ? num : null;
  };
  const readDescribedBy = (el) =>
    (el?.getAttribute("aria-describedby") || "")
      .split(/\\s+/)
      .filter(Boolean)
      .map((id) => (document.getElementById(id)?.textContent || "").trim())
      .filter(Boolean)
      .join(" ");
  const menuItem = slider.closest('[role="menuitem"]') || document.querySelector('[data-radix-popper-content-wrapper] [role="menuitem"][aria-label="Power"]');
  const parts = [
    (slider.getAttribute("aria-valuetext") || "").trim(),
    readDescribedBy(slider),
    readDescribedBy(menuItem),
    (menuItem?.textContent || "").trim(),
  ].filter(Boolean);
  const announcement = parts.join(" ").trim() || undefined;
  return JSON.stringify({
    found: true,
    min: parseAttr("aria-valuemin"),
    max: parseAttr("aria-valuemax"),
    now: parseAttr("aria-valuenow"),
    announcement,
  });
})()`;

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
  await waitForPageFn(session, `Boolean(document.querySelector('${SLIDER_SELECTOR}'))`, { signal });
  let sliderState = await session.evalDecoded(READ_SLIDER_STATE_JS, parseSlider, { signal });

  let bounds: { min: number; max: number; now: number };
  try {
    bounds = verifyChatGptSliderBounds(sliderState, tier);
  } catch (error) {
    await session.press("Escape", { signal }).catch(() => undefined);
    throw error;
  }

  const current = bounds.now;
  if (current !== targetStep) {
    // Focus the Radix slider thumb and step with native Arrow keys so React state updates reliably.
    await session.evalRaw(
      `(() => {
        const slider = document.querySelector('${SLIDER_SELECTOR}');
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
        `Number(document.querySelector('${SLIDER_SELECTOR}')?.getAttribute("aria-valuenow")) === ${expected}`,
        { signal },
      ).catch(() => undefined);
    }

    sliderState = await session.evalDecoded(READ_SLIDER_STATE_JS, parseSlider, { signal });
  }

  try {
    verifyChatGptSliderSelected(sliderState, tier);
  } finally {
    await session.press("Escape", { signal }).catch(() => undefined);
    await waitForPageFn(session, `!document.querySelector('${SLIDER_SELECTOR}')`, { signal }).catch(
      () => undefined,
    );
  }
  await log(
    `Selected ChatGPT tier=${tier} (power slider step ${targetStep}${sliderState.announcement !== undefined && sliderState.announcement !== "" ? `, "${sliderState.announcement}"` : ""}).`,
  );
}

async function uploadArchive(
  session: BrowserSession,
  archivePath: string,
  signal: AbortSignal,
  log: (line: string) => Promise<void>,
): Promise<void> {
  const filename = basename(archivePath);
  const { selector: inputSelector } = await session.evalDecoded(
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
    parseSelector,
    { signal },
  );

  if (inputSelector === "") {
    throw new Error("Could not find ChatGPT file upload input on page.");
  }

  await log(`Uploading archive ${filename} via ${inputSelector}`);
  const { alertCount: baselineAlertCount } = await session.evalDecoded(
    `(() => JSON.stringify({ alertCount: document.querySelectorAll('[role="alert"]').length }))()`,
    parseAlertCount,
    { signal },
  );
  await session.upload(inputSelector, archivePath, {
    signal,
    timeoutMs: CHATGPT_UPLOAD_TIMEOUT_MS,
  });

  await waitUntil<boolean>(
    async () => {
      const ready = await session.evalDecoded(
        `((name, baseAlerts) => {
          const form = document.querySelector("form") || document.body;
          const removeBtn = Array.from(form.querySelectorAll('button[aria-label^="Remove "]')).find((btn) =>
            (btn.getAttribute("aria-label") || "").includes(name)
          );
          const formText = (form.innerText || form.textContent || "");
          const textHasFile = formText.includes(name);
          const progress = Boolean(form.querySelector('[role="progressbar"], [aria-busy="true"]'));
          const newAlerts = Array.from(document.querySelectorAll('[role="alert"]'))
            .slice(baseAlerts)
            .map((el) => (el.textContent || "").trim())
            .filter(Boolean);
          return JSON.stringify({
            attached: Boolean(removeBtn || textHasFile),
            uploading: progress,
            formText,
            newAlerts,
          });
        })(${JSON.stringify(filename)}, ${baselineAlertCount})`,
        parseUpload,
        { signal },
      );
      const uploadErr = detectUploadErrorText({
        formText: ready.formText,
        newAlerts: ready.newAlerts,
      });
      if (uploadErr !== undefined) {
        throw new Error(`ChatGPT rejected archive upload: ${uploadErr}`);
      }
      return ready.attached && !ready.uploading ? true : undefined;
    },
    {
      timeoutMs: CHATGPT_UPLOAD_TIMEOUT_MS,
      pollMs: 1_000,
      signal,
      description: `ChatGPT archive attachment (${filename})`,
    },
  );
  await log(`Confirmed archive attached: ${filename}`);
}

async function fillAndSendPrompt(
  session: BrowserSession,
  prompt: string,
  signal: AbortSignal,
): Promise<void> {
  // Set multi-line content into ProseMirror reliably via focused insertText / DataTransfer paste fallback.
  const injected = await session.evalDecoded(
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
    parseInjection,
    { signal },
  );

  if (!injected.ok) {
    await session.fill("#prompt-textarea", prompt, { signal });
  }

  const sendCandidateExpr = `['button[data-testid="send-button"]','button[aria-label="Send prompt"]','button[aria-label="Send"]','form button[type="submit"]']`;
  await waitForPageFn(
    session,
    `${sendCandidateExpr}.some((s) => { const b = document.querySelector(s); return Boolean(b && !b.disabled && b.offsetParent !== null); })`,
    { signal },
  );
  const { selector: sendSelector } = await session.evalDecoded(
    `(() => {
      for (const sel of ${sendCandidateExpr}) {
        const btn = document.querySelector(sel);
        if (btn instanceof HTMLButtonElement && !btn.disabled && btn.offsetParent !== null) {
          return JSON.stringify({ selector: sel });
        }
      }
      return JSON.stringify({ selector: "" });
    })()`,
    parseSelector,
    { signal },
  );
  if (sendSelector === "") {
    throw new Error("Could not locate enabled ChatGPT Send button.");
  }

  await session.click(sendSelector, { signal });
}

async function readTurnSnapshot(
  session: BrowserSession,
  baselineHeadings: number,
  baselineAlerts: number,
  signal: AbortSignal,
): Promise<ChatGptTurnSnapshot> {
  return session.evalDecoded(
    `((baseHeadings, baseAlerts) => {
      ${READ_ASSISTANT_TURNS_JS}
      const stopBtn = Array.from(document.querySelectorAll(
        'button[data-testid="stop-button"], [data-composer-trailing-controls] button[aria-label="Stop" i], ' +
        ':is(main, form) button:is([aria-label="Stop generating" i], [aria-label="Stop streaming" i])',
      )).find((btn) => btn.offsetParent !== null);

      let latestText = "";
      let latestArtifactCount = 0;
      let turnErrorBanner = "";
      if (headings.length > baseHeadings) {
        const lastHeading = headings[headings.length - 1];
        const turnRoot = assistantTurn(lastHeading);
        const container =
          lastHeading.nextElementSibling ||
          lastHeading.closest("article")?.querySelector('[data-message-author-role="assistant"]') ||
          lastHeading.parentElement;
        latestText = (${READ_TURN_MARKDOWN_JS})(container, ".markdown, .prose");
        if (turnRoot) {
          const artifactNodes = new Set(
            turnRoot.querySelectorAll(
              'button[aria-label^="Open preview of "], a[download], button[aria-label*="Download" i], a[aria-label*="Download" i]',
            ),
          );
          latestArtifactCount = artifactNodes.size;
          const turnErr = Array.from(turnRoot.querySelectorAll('[role="alert"], .text-token-text-error'))
            .map((el) => (el.textContent || "").trim())
            .find((t) => /something went wrong|reached your|network error|try again|error generating|regenerate/i.test(t));
          if (turnErr) turnErrorBanner = turnErr;
        }
      }

      let errorEl = turnErrorBanner;
      if (!errorEl && headings.length <= baseHeadings) {
        const docAlerts = Array.from(document.querySelectorAll('[role="alert"], .text-token-text-error'))
          .map((el) => (el.textContent || "").trim())
          .filter((t) => /something went wrong|reached your|network error|try again|error generating/i.test(t));
        if (docAlerts.length > baseAlerts) {
          errorEl = docAlerts[docAlerts.length - 1] || "";
        }
      }

      return JSON.stringify({
        url: location.href,
        headingCount: headings.length,
        copyCount: copies.size,
        isGenerating: Boolean(stopBtn),
        latestText,
        latestArtifactCount,
        errorBanner: errorEl || undefined,
      });
    })(${baselineHeadings}, ${baselineAlerts})`,
    parseTurn,
    { signal },
  );
}

async function previewDownloadSelector(
  session: BrowserSession,
  index: number,
  signal: AbortSignal,
): Promise<string> {
  const findDownload = () =>
    session.evalDecoded(
      `((idx) => {
      const preview = document.querySelector('[data-oracle-preview-idx="' + idx + '"]');
      const wrapper = preview?.closest("div") || preview?.parentElement;
      const dl = wrapper?.querySelector('button[aria-label="Download file"], a[download]');
      if (!dl) return JSON.stringify({ selector: "" });
      dl.setAttribute("data-oracle-dl-idx", String(idx));
      return JSON.stringify({ selector: '[data-oracle-dl-idx="' + idx + '"]' });
    })(${index})`,
      parseSelector,
      { signal },
    );
  // Tag the control before hovering, then retry if the preview exposes it only on hover.
  const { selector } = await findDownload();
  await session.hover(`[data-oracle-preview-idx="${index}"]`, { signal }).catch(() => undefined);
  if (selector !== "") {
    return selector;
  }
  await waitForPageFn(
    session,
    `Boolean(document.querySelector('[data-oracle-preview-idx="${index}"]')?.closest("div")?.querySelector('button[aria-label="Download file"], a[download]'))`,
    { signal },
  ).catch(() => undefined);
  return (await findDownload()).selector;
}

async function downloadArtifacts(
  session: BrowserSession,
  baselineHeadings: number,
  artifactsDir: string,
  signal: AbortSignal,
  log: (line: string) => Promise<void>,
): Promise<{ artifacts: DownloadedArtifact[]; warnings: string[] }> {
  // Scope artifact discovery strictly to the latest assistant turn so user-turn upload cards are excluded.
  const candidates = await session.evalDecoded(
    `((baseHeadings) => {
      const headings = Array.from(document.querySelectorAll('h1, h2, h3, h4, h5, h6, [role="heading"]')).filter((el) =>
        /^ChatGPT said:/i.test((el.textContent || "").trim())
      );
      if (headings.length <= baseHeadings) return JSON.stringify([]);
      const lastHeading = headings[headings.length - 1];
      const turnRoot = lastHeading.closest("article") || lastHeading.parentElement;
      if (!turnRoot) return JSON.stringify([]);
      const seen = new Set();
      const items = [];
      const previews = Array.from(turnRoot.querySelectorAll('button[aria-label^="Open preview of "]'));
      for (const btn of previews) {
        const idx = items.length;
        btn.setAttribute("data-oracle-preview-idx", String(idx));
        const wrapper = btn.closest("div") || btn.parentElement;
        const siblingDl = wrapper?.querySelector('button[aria-label="Download file"], a[download]');
        if (siblingDl) seen.add(siblingDl);
        seen.add(btn);
        items.push({
          index: idx,
          kind: "preview",
          rawName: (btn.getAttribute("aria-label") || "").replace(/^Open preview of\\s+/i, "").trim(),
        });
      }
      const directControls = Array.from(
        turnRoot.querySelectorAll('a[download], button[aria-label*="Download" i], a[aria-label*="Download" i]'),
      );
      for (const el of directControls) {
        if (seen.has(el)) continue;
        seen.add(el);
        const idx = items.length;
        el.setAttribute("data-oracle-dl-idx", String(idx));
        const rawName =
          el.getAttribute("download") ||
          (el.getAttribute("aria-label") || "").replace(/^Download\\s*(file)?\\s*/i, "").trim() ||
          (el.textContent || "").trim();
        items.push({ index: idx, kind: "direct", rawName });
      }
      return JSON.stringify(items);
    })(${baselineHeadings})`,
    parseCandidates,
    { signal },
  );

  if (candidates.length === 0) {
    return { artifacts: [], warnings: [] };
  }

  await mkdir(artifactsDir, { recursive: true, mode: 0o700 });
  const usedNames = new Set<string>();
  const artifacts: DownloadedArtifact[] = [];
  const warnings: string[] = [];

  for (const [i, candidate] of candidates.entries()) {
    signal.throwIfAborted();
    const safeName = sanitizeArtifactName(candidate.rawName, i, usedNames);
    const destPath = join(artifactsDir, safeName);

    let finalSelector: string;
    try {
      finalSelector =
        candidate.kind === "direct"
          ? `[data-oracle-dl-idx="${candidate.index}"]`
          : await previewDownloadSelector(session, candidate.index, signal);
    } catch (error) {
      signal.throwIfAborted();
      warnings.push(
        `Could not locate download button for artifact "${safeName}": ${String(error)}`,
      );
      continue;
    }

    if (finalSelector === "") {
      warnings.push(`Could not locate download button for artifact "${safeName}".`);
      continue;
    }

    try {
      await session.download(finalSelector, destPath, {
        signal,
        timeoutMs: CHATGPT_UPLOAD_TIMEOUT_MS,
      });
    } catch (error) {
      signal.throwIfAborted();
      warnings.push(`Failed to download artifact "${safeName}": ${String(error)}`);
      continue;
    }
    const downloaded = await inspectDownloadedArtifact(destPath, safeName, signal);
    if ("warning" in downloaded) {
      warnings.push(downloaded.warning);
    } else {
      artifacts.push(downloaded.artifact);
      await log(`Downloaded artifact ${safeName} (${downloaded.artifact.bytes} bytes).`);
    }
  }

  signal.throwIfAborted();
  return { artifacts, warnings };
}

export const chatgptDriver: ProviderDriver = {
  async run(ctx: ProviderRunContext): Promise<ProviderRunResult> {
    const {
      job,
      session,
      prompt,
      archivePath,
      artifactsDir,
      signal,
      onPhase,
      onConversation,
      onArchiveUploaded,
      log,
    } = ctx;
    const targetUrl = job.chatUrl ?? "https://chatgpt.com/";
    const tier: ChatGptTier = job.tier ?? "pro";

    await onPhase("verifying_auth");
    await log(`Opening ${targetUrl}`);
    await session.open(targetUrl, { signal });

    let retriedOutage = false;
    const auth = await waitUntil(
      async () => {
        const probe = authProbeFields(await probeProviderAuthInPage(session, "chatgpt", signal));
        const page = await session.evalDecoded(
          `(() => JSON.stringify({
            url: location.href,
            bodyText: (document.body?.innerText || "").slice(0, 2000),
            hasComposer: Boolean(document.querySelector('#prompt-textarea, [aria-label="Ask ChatGPT"], form [contenteditable="true"]')),
            hasModelButton: Boolean(document.querySelector('button[aria-label="Select ChatGPT model"]')),
          }))()`,
          parsePage,
          { signal },
        );
        const state = classifyPageReadiness({
          authenticated: probe.authenticated,
          authReason: probe.reason,
          url: page.url,
          bodyText: page.bodyText,
          hasComposer: page.hasComposer,
          hasModelButton: page.hasModelButton,
        });
        if (state === "ready") {
          return probe;
        }
        if (state === "login_required") {
          throw new Error("ChatGPT session is not signed in. Run /oracle-auth chatgpt and retry.");
        }
        if (state === "challenge") {
          throw new Error(
            "ChatGPT presented a human verification/Cloudflare challenge. Run /oracle-auth chatgpt to refresh the session.",
          );
        }
        if (state === "outage") {
          if (!retriedOutage) {
            retriedOutage = true;
            await log("Detected transient ChatGPT outage/rate-limit page; reloading once.");
            await session.open(targetUrl, { signal });
            return;
          }
          throw new Error("ChatGPT page reported a transient outage or rate limit after reload.");
        }
        return;
      },
      {
        timeoutMs: DEFAULT_UI_WAIT_MS,
        pollMs: 1_000,
        signal,
        description: "ChatGPT session readiness",
      },
    );
    await log(`Verified ChatGPT auth (${auth.accountHint ?? "signed in"}).`);

    const baseline = await readBaseline(session, signal);

    await onPhase("selecting_model");
    await selectChatGptTier(session, tier, signal, log);

    if (archivePath !== undefined && archivePath !== "") {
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
        const snap = await readTurnSnapshot(
          session,
          baseline.headingCount,
          baseline.alertCount,
          signal,
        );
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
        return;
      },
      {
        timeoutMs: DEFAULT_UI_WAIT_MS,
        pollMs: 500,
        signal,
        description: "ChatGPT prompt submission acknowledgement",
      },
    );
    await onArchiveUploaded();

    let recordedUrl = job.chatUrl;
    let lastSignature = "";
    let stablePolls = 0;

    const finalSnap = await waitUntil<ChatGptTurnSnapshot>(
      async () => {
        const snap = await readTurnSnapshot(
          session,
          baseline.headingCount,
          baseline.alertCount,
          signal,
        );
        const conv = extractChatGptConversation(snap.url);
        if (conv?.conversationId !== undefined && conv.chatUrl !== recordedUrl) {
          recordedUrl = conv.chatUrl;
          await onConversation(conv);
        }

        if (snap.errorBanner !== undefined && snap.errorBanner !== "" && !snap.isGenerating) {
          throw new Error(`ChatGPT error: ${snap.errorBanner}`);
        }

        const ready = isTurnComplete({
          isGenerating: snap.isGenerating,
          hasNewTurn: snap.headingCount > baseline.headingCount,
          copyReady: snap.copyCount > baseline.copyCount,
          latestText: snap.latestText,
          latestArtifactCount: snap.latestArtifactCount,
          errorBanner: snap.errorBanner,
        });
        const signature = `${snap.latestText}\0${snap.latestArtifactCount}`;

        if (ready) {
          if (signature === lastSignature) {
            stablePolls += 1;
            if (stablePolls >= 2) {
              return snap;
            }
          } else {
            lastSignature = signature;
            stablePolls = 1;
          }
        } else {
          lastSignature = signature;
          stablePolls = 0;
        }
        return;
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
      const dl = await captureArtifactsOrWarn(
        () => downloadArtifacts(session, baseline.headingCount, artifactsDir, signal, log),
        signal,
        log,
      );
      artifacts = dl.artifacts;
      artifactWarnings = dl.warnings;
    }
    signal.throwIfAborted();

    return {
      responseText: finalSnap.latestText,
      ...finalConv,
      artifacts,
      artifactWarnings,
    };
  },
};

export default chatgptDriver;

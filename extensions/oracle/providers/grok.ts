import { mkdir } from "node:fs/promises";
import { basename, join } from "node:path";
import * as v from "valibot";
import { authProbeFields, probeProviderAuthInPage } from "../auth.ts";
import type { BrowserSession } from "../browser.ts";
import type { GrokMode } from "../config.ts";
import type { DownloadedArtifact } from "../job-store.ts";
import {
  parsePage,
  parseSelector,
  parseInjection,
  parseAlertCount,
  parseUpload,
  turnFields,
  artifactFields,
  DEFAULT_UI_WAIT_MS,
  READ_TURN_MARKDOWN_JS,
  GROK_UPLOAD_TIMEOUT_MS,
  canonicalizeGrokUrl,
  captureArtifactsOrWarn,
  classifyPageReadiness,
  detectUploadErrorText,
  isSendAccepted,
  isTurnComplete,
  sanitizeArtifactName,
  inspectDownloadedArtifact,
  waitForPageFn,
  waitUntil,
} from "./common.ts";
import type { ProviderDriver, ProviderRunContext, ProviderRunResult } from "./types.ts";

const GROK_STOP_LABEL_PATTERN =
  "^stop$|\\bstop\\s+(?:model\\s+response|generating|response|streaming)\\b";
const GROK_STOP_LABEL_RE = new RegExp(GROK_STOP_LABEL_PATTERN, "i");

export function isGrokStopLabel(label: string): boolean {
  return GROK_STOP_LABEL_RE.test(label.trim());
}

export const GROK_MODE_LABEL: Readonly<Record<GrokMode, string>> = Object.freeze({
  auto: "Auto",
  fast: "Fast",
  expert: "Expert",
  build: "Build",
  heavy: "Heavy",
});

const parseBaseline = v.parser(v.object({ responseCount: v.number(), alertCount: v.number() }));
const parseLabel = v.parser(v.object({ label: v.string() }));
const parseMenu = v.parser(v.object({ found: v.boolean(), available: v.array(v.string()) }));
const parseModel = v.parser(
  v.object({ url: v.string(), modelLabel: v.string(), paywall: v.boolean() }),
);
const parseTurn = v.parser(
  v.object({ ...turnFields, responseCount: v.number(), latestCopyReady: v.boolean() }),
);
type GrokTurnSnapshot = ReturnType<typeof parseTurn>;
const parseCandidates = v.parser(v.array(v.object(artifactFields)));

async function readBaseline(
  session: BrowserSession,
  signal: AbortSignal,
): Promise<ReturnType<typeof parseBaseline>> {
  return session.evalDecoded(
    `(() => {
      const responses = Array.from(document.querySelectorAll('div[id^="response-"]')).filter((el) =>
        Boolean(el.querySelector('[data-testid="assistant-message"]'))
      );
      const alerts = Array.from(document.querySelectorAll('[role="alert"]'))
        .map((el) => (el.textContent || "").trim())
        .filter((t) => /something went wrong|rate limit|try again|error/i.test(t));
      return JSON.stringify({
        responseCount: responses.length,
        alertCount: alerts.length,
      });
    })()`,
    parseBaseline,
    { signal },
  );
}

async function selectGrokMode(
  session: BrowserSession,
  mode: GrokMode,
  signal: AbortSignal,
  log: (line: string) => Promise<void>,
): Promise<void> {
  const targetLabel = GROK_MODE_LABEL[mode];
  const { label: currentLabel } = await session.evalDecoded(
    `(() => {
      const btn = document.querySelector('button[aria-label^="Model:"]');
      return JSON.stringify({ label: btn?.getAttribute("aria-label") || "" });
    })()`,
    parseLabel,
    { signal },
  );

  if (currentLabel === "") {
    throw new Error("Could not find Grok model selector button on page.");
  }

  if (new RegExp(`^Model:\\s*${targetLabel}\\b`, "i").test(currentLabel)) {
    await log(`Grok mode already set to ${targetLabel}.`);
    return;
  }

  await session.click('button[aria-label^="Model:"]', { signal });
  await waitForPageFn(
    session,
    `document.querySelectorAll('[role="menuitemcheckbox"], [role="menuitemradio"], [role="menuitem"]').length > 0`,
    { signal },
  );

  const clicked = await session.evalDecoded(
    `((target) => {
      const items = Array.from(document.querySelectorAll('[role="menuitemcheckbox"], [role="menuitemradio"], [role="menuitem"]'));
      const available = [];
      for (const item of items) {
        const text = (item.textContent || "").trim();
        const firstLine = text.split(/\\n/)[0]?.trim() || text;
        available.push(firstLine);
        if (firstLine.toLowerCase() === target.toLowerCase() || text.toLowerCase().startsWith(target.toLowerCase())) {
          if (item instanceof HTMLElement) item.click();
          return JSON.stringify({ found: true, available });
        }
      }
      return JSON.stringify({ found: false, available });
    })(${JSON.stringify(targetLabel)})`,
    parseMenu,
    { signal },
  );

  if (!clicked.found) {
    const available = clicked.available.join(", ");
    await session.press("Escape", { signal }).catch(() => undefined);
    throw new Error(
      `Grok mode "${mode}" (${targetLabel}) not found in model menu (available: ${available === "" ? "none" : available}).`,
    );
  }

  await waitForPageFn(
    session,
    `((target) => {
      const label = document.querySelector('button[aria-label^="Model:"]')?.getAttribute("aria-label") || "";
      const dialog = Array.from(document.querySelectorAll('[role="dialog"]')).map((e) => e.textContent || "").join(" ");
      return location.hash.includes("subscribe") ||
        /upgrade to supergrok|supergrok heavy|subscribe to/i.test(dialog) ||
        new RegExp("^Model:\\\\s*" + target + "\\\\b", "i").test(label);
    })(${JSON.stringify(targetLabel)})`,
    { signal },
  ).catch(() => undefined);

  // Detect subscription/paywall redirect (e.g. Heavy on non-SuperGrok-Heavy accounts redirects to #subscribe).
  const postState = await session.evalDecoded(
    `(() => {
      const btn = document.querySelector('button[aria-label^="Model:"]');
      const dialogText = Array.from(document.querySelectorAll('[role="dialog"]'))
        .map((el) => (el.textContent || "").trim())
        .join(" ");
      const paywall =
        location.hash.includes("subscribe") ||
        /upgrade to supergrok|supergrok heavy|subscribe to/i.test(dialogText);
      return JSON.stringify({
        url: location.href,
        modelLabel: btn?.getAttribute("aria-label") || "",
        paywall,
      });
    })()`,
    parseModel,
    { signal },
  );

  if (postState.paywall) {
    throw new Error(
      `Grok mode "${mode}" (${targetLabel}) requires a higher subscription plan on this account. Try mode "expert" or "auto".`,
    );
  }

  if (!new RegExp(`^Model:\\s*${targetLabel}\\b`, "i").test(postState.modelLabel)) {
    throw new Error(
      `Grok mode selection did not stick: requested "${targetLabel}", button reports "${postState.modelLabel === "" ? "unknown" : postState.modelLabel}".`,
    );
  }

  await log(`Selected Grok mode=${mode} (${postState.modelLabel}).`);
}

async function uploadArchive(
  session: BrowserSession,
  archivePath: string,
  signal: AbortSignal,
  log: (line: string) => Promise<void>,
): Promise<void> {
  const filename = basename(archivePath);
  await log(`Uploading archive ${filename} to Grok`);
  const { alertCount: baselineAlertCount } = await session.evalDecoded(
    `(() => JSON.stringify({ alertCount: document.querySelectorAll('[role="alert"]').length }))()`,
    parseAlertCount,
    { signal },
  );
  await session.upload('input[type="file"]', archivePath, {
    signal,
    timeoutMs: GROK_UPLOAD_TIMEOUT_MS,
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
          const uploading = Boolean(form.querySelector('[role="progressbar"], [aria-busy="true"]'));
          const newAlerts = Array.from(document.querySelectorAll('[role="alert"]'))
            .slice(baseAlerts)
            .map((el) => (el.textContent || "").trim())
            .filter(Boolean);
          return JSON.stringify({
            attached: Boolean(removeBtn || textHasFile),
            uploading,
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
        throw new Error(`Grok rejected archive upload: ${uploadErr}`);
      }
      return ready.attached && !ready.uploading ? true : undefined;
    },
    {
      timeoutMs: GROK_UPLOAD_TIMEOUT_MS,
      pollMs: 1_000,
      signal,
      description: `Grok archive attachment (${filename})`,
    },
  );
  await log(`Confirmed Grok archive attached: ${filename}`);
}

async function fillAndSendPrompt(
  session: BrowserSession,
  prompt: string,
  signal: AbortSignal,
): Promise<void> {
  const injected = await session.evalDecoded(
    `((text) => {
      const el =
        document.querySelector('[aria-label="Message Grok"]') ||
        document.querySelector('[aria-label="Ask Grok anything"]') ||
        document.querySelector('form [contenteditable="true"]') ||
        document.querySelector("form textarea");
      if (!(el instanceof HTMLElement)) return JSON.stringify({ ok: false });
      el.focus();
      if (el instanceof HTMLTextAreaElement) {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
        if (setter) setter.call(el, text);
        else el.value = text;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        return JSON.stringify({ ok: el.value.trim().length > 0 });
      }
      const sel = window.getSelection();
      if (sel) {
        const range = document.createRange();
        range.selectNodeContents(el);
        sel.removeAllRanges();
        sel.addRange(range);
      }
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
    await session.fill('[aria-label="Message Grok"]', prompt, { signal });
  }

  const submitCandidateExpr = `['form button[type="submit"]','button[aria-label="Submit"]','button[aria-label="Send"]']`;
  await waitForPageFn(
    session,
    `${submitCandidateExpr}.some((s) => { const b = document.querySelector(s); return Boolean(b && !b.disabled && b.offsetParent !== null); })`,
    { signal },
  );
  const { selector: submitSelector } = await session.evalDecoded(
    `(() => {
      for (const candidate of ${submitCandidateExpr}) {
        const btn = document.querySelector(candidate);
        if (btn instanceof HTMLButtonElement && !btn.disabled && btn.offsetParent !== null) {
          return JSON.stringify({ selector: candidate });
        }
      }
      return JSON.stringify({ selector: "" });
    })()`,
    parseSelector,
    { signal },
  );
  if (submitSelector === "") {
    throw new Error("Could not locate enabled Grok Submit button.");
  }

  await session.click(submitSelector, { signal });
}

async function readTurnSnapshot(
  session: BrowserSession,
  baselineResponses: number,
  baselineAlerts: number,
  signal: AbortSignal,
): Promise<GrokTurnSnapshot> {
  return session.evalDecoded(
    `((baseCount, baseAlerts, stopPattern) => {
      const stopRe = new RegExp(stopPattern, "i");
      const responses = Array.from(document.querySelectorAll('div[id^="response-"]')).filter((el) =>
        Boolean(el.querySelector('[data-testid="assistant-message"]'))
      );
      const stopBtn = Array.from(document.querySelectorAll("button")).find((btn) => {
        if (btn.offsetParent === null) return false;
        const label = (btn.getAttribute("aria-label") || btn.textContent || "").trim();
        return stopRe.test(label);
      });

      let latestText = "";
      let latestCopyReady = false;
      let latestArtifactCount = 0;
      if (responses.length > baseCount) {
        const latest = responses[responses.length - 1];
        const msg = latest.querySelector('[data-testid="assistant-message"]');
        latestText = (${READ_TURN_MARKDOWN_JS})(msg, ".response-content-markdown, .markdown, .prose");
        latestCopyReady = Boolean(
          latest.querySelector('[data-testid="response-footer-actions"] button[aria-label="Copy response"]')
            || latest.querySelector('button[aria-label="Copy response"]')
        );
        latestArtifactCount = latest.querySelectorAll('a[download], button[aria-label*="Download"]').length;
      }

      let turnErrorBanner = "";
      if (responses.length > baseCount) {
        const latest = responses[responses.length - 1];
        turnErrorBanner =
          Array.from(latest.querySelectorAll('[role="alert"]'))
            .map((el) => (el.textContent || "").trim())
            .find((t) => /something went wrong|rate limit|try again|error/i.test(t)) || "";
      }
      let errorEl = turnErrorBanner;
      if (!errorEl && responses.length <= baseCount) {
        const docAlerts = Array.from(document.querySelectorAll('[role="alert"]'))
          .map((el) => (el.textContent || "").trim())
          .filter((t) => /something went wrong|rate limit|try again|error/i.test(t));
        if (docAlerts.length > baseAlerts) {
          errorEl = docAlerts[docAlerts.length - 1] || "";
        }
      }

      return JSON.stringify({
        url: location.href,
        responseCount: responses.length,
        latestCopyReady,
        isGenerating: Boolean(stopBtn),
        latestText,
        latestArtifactCount,
        errorBanner: errorEl || undefined,
      });
    })(${baselineResponses}, ${baselineAlerts}, ${JSON.stringify(GROK_STOP_LABEL_PATTERN)})`,
    parseTurn,
    { signal },
  );
}

async function downloadArtifacts(
  session: BrowserSession,
  baselineResponses: number,
  artifactsDir: string,
  signal: AbortSignal,
  log: (line: string) => Promise<void>,
): Promise<{ artifacts: DownloadedArtifact[]; warnings: string[] }> {
  // Scope artifact candidates strictly to the latest assistant response div (excluding user turns and global controls).
  const candidates = await session.evalDecoded(
    `((baseCount) => {
      const responses = Array.from(document.querySelectorAll('div[id^="response-"]')).filter((el) =>
        Boolean(el.querySelector('[data-testid="assistant-message"]'))
      );
      if (responses.length <= baseCount) return JSON.stringify([]);
      const latest = responses[responses.length - 1];
      const els = Array.from(latest.querySelectorAll('a[download], button[aria-label*="Download"]'));
      return JSON.stringify(
        els.map((el, i) => {
          el.setAttribute("data-oracle-grok-dl", String(i));
          const rawName =
            el.getAttribute("download") ||
            (el.getAttribute("aria-label") || "").replace(/^Download\\s*/i, "").trim() ||
            (el.textContent || "").trim();
          return { index: i, rawName };
        })
      );
    })(${baselineResponses})`,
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
    try {
      await session.download(`[data-oracle-grok-dl="${candidate.index}"]`, destPath, {
        signal,
        timeoutMs: GROK_UPLOAD_TIMEOUT_MS,
      });
    } catch (error) {
      signal.throwIfAborted();
      warnings.push(`Failed to download Grok artifact "${safeName}": ${String(error)}`);
      continue;
    }
    const downloaded = await inspectDownloadedArtifact(destPath, safeName, signal);
    if ("warning" in downloaded) {
      warnings.push(downloaded.warning);
    } else {
      artifacts.push(downloaded.artifact);
      await log(`Downloaded Grok artifact ${safeName} (${downloaded.artifact.bytes} bytes).`);
    }
  }

  signal.throwIfAborted();
  return { artifacts, warnings };
}

export const grokDriver: ProviderDriver = {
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
    const targetUrl = job.chatUrl ?? "https://grok.com/";
    const mode: GrokMode = job.mode ?? "expert";

    await onPhase("verifying_auth");
    await log(`Opening ${targetUrl}`);
    await session.open(targetUrl, { signal });

    let retriedOutage = false;
    const auth = await waitUntil(
      async () => {
        const probe = authProbeFields(await probeProviderAuthInPage(session, "grok", signal));
        const page = await session.evalDecoded(
          `(() => JSON.stringify({
            url: location.href,
            bodyText: (document.body?.innerText || "").slice(0, 2000),
            hasComposer: Boolean(document.querySelector('[aria-label="Message Grok"], form [contenteditable="true"], textarea')),
            hasModelButton: Boolean(document.querySelector('button[aria-label^="Model:"]')),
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
          throw new Error("Grok session is not signed in. Run /oracle-auth grok and retry.");
        }
        if (state === "challenge") {
          throw new Error(
            "Grok presented a human verification/Cloudflare challenge. Run /oracle-auth grok to refresh the session.",
          );
        }
        if (state === "outage") {
          if (!retriedOutage) {
            retriedOutage = true;
            await log("Detected transient Grok outage/rate-limit page; reloading once.");
            await session.open(targetUrl, { signal });
            return;
          }
          throw new Error("Grok page reported a transient outage or rate limit after reload.");
        }
        return;
      },
      {
        timeoutMs: DEFAULT_UI_WAIT_MS,
        pollMs: 1_000,
        signal,
        description: "Grok session readiness",
      },
    );
    await log(`Verified Grok auth (${auth.accountHint ?? "signed in"}).`);

    const baseline = await readBaseline(session, signal);

    await onPhase("selecting_model");
    await selectGrokMode(session, mode, signal, log);

    if (archivePath !== undefined && archivePath !== "") {
      await onPhase("uploading");
      await uploadArchive(session, archivePath, signal, log);
    }

    await onPhase("awaiting_response");
    const preSendUrl = await session.getUrl({ signal }).catch(() => targetUrl);
    await fillAndSendPrompt(session, prompt, signal);
    await log("Prompt submitted to Grok.");

    const isFollowUp = Boolean(job.chatUrl);
    await waitUntil<boolean>(
      async () => {
        const snap = await readTurnSnapshot(
          session,
          baseline.responseCount,
          baseline.alertCount,
          signal,
        );
        if (
          isSendAccepted({
            isFollowUp,
            preSendUrl,
            currentUrl: snap.url,
            isGenerating: snap.isGenerating,
            hasNewTurn: snap.responseCount > baseline.responseCount,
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
        description: "Grok prompt submission acknowledgement",
      },
    );
    await onArchiveUploaded();

    let recordedUrl = job.chatUrl;
    let lastSignature = "";
    let stablePolls = 0;

    const finalSnap = await waitUntil<GrokTurnSnapshot>(
      async () => {
        const snap = await readTurnSnapshot(
          session,
          baseline.responseCount,
          baseline.alertCount,
          signal,
        );
        const conv = canonicalizeGrokUrl(snap.url);
        if (conv?.conversationId !== undefined && conv.chatUrl !== recordedUrl) {
          recordedUrl = conv.chatUrl;
          await onConversation(conv);
        }

        if (snap.errorBanner !== undefined && snap.errorBanner !== "" && !snap.isGenerating) {
          throw new Error(`Grok error: ${snap.errorBanner}`);
        }

        const ready = isTurnComplete({
          isGenerating: snap.isGenerating,
          hasNewTurn: snap.responseCount > baseline.responseCount,
          copyReady: snap.latestCopyReady,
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
        description: "Grok response completion",
      },
    );

    const finalConv = canonicalizeGrokUrl(finalSnap.url);
    let artifacts: DownloadedArtifact[] = [];
    let artifactWarnings: string[] = [];

    if (job.artifactsCapture) {
      await onPhase("downloading_artifacts");
      const dl = await captureArtifactsOrWarn(
        () => downloadArtifacts(session, baseline.responseCount, artifactsDir, signal, log),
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

export default grokDriver;

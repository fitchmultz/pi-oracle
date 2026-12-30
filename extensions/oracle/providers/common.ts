import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, extname } from "node:path";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import * as v from "valibot";
import { isTransientNavigationError } from "../auth.ts";
import { runAgentBrowser, type BrowserSession } from "../browser.ts";
import { getProviderSpec, hasErrorCode, type OracleProvider } from "../config.ts";
import type { DownloadedArtifact } from "../job-store.ts";
import type { Conversation } from "./types.ts";

export const parsePage = v.parser(
  v.object({
    url: v.string(),
    bodyText: v.string(),
    hasComposer: v.boolean(),
    hasModelButton: v.boolean(),
  }),
);
export const parseSelector = v.parser(v.object({ selector: v.string() }));
export const parseInjection = v.parser(
  v.object({ ok: v.boolean(), reason: v.optional(v.string()) }),
);
export const parseAlertCount = v.parser(v.object({ alertCount: v.number() }));
export const parseUpload = v.parser(
  v.object({
    attached: v.boolean(),
    uploading: v.boolean(),
    formText: v.string(),
    newAlerts: v.array(v.string()),
  }),
);
export const turnFields = {
  url: v.string(),
  isGenerating: v.boolean(),
  latestText: v.string(),
  latestArtifactCount: v.number(),
  errorBanner: v.exactOptional(v.string()),
};
export const artifactFields = { index: v.number(), rawName: v.string() };

/** Matches agent-browser's documented AGENT_BROWSER_DEFAULT_TIMEOUT (25s). */
export const DEFAULT_UI_WAIT_MS = 25_000;
/** Provider upload/download ceilings aligned with PROVIDER_SPECS.maxArchiveBytes (ChatGPT 512 MiB -> 10m; Grok 150 MiB -> 5m). */
export const CHATGPT_UPLOAD_TIMEOUT_MS = 600_000;
export const GROK_UPLOAD_TIMEOUT_MS = 300_000;

interface WaitUntilOptions {
  timeoutMs: number;
  pollMs: number;
  signal?: AbortSignal;
  description: string;
}

/** Delegates simple DOM/UI readiness waits directly to native `agent-browser wait --fn`. */
export async function waitForPageFn(
  session: BrowserSession,
  expression: string,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<void> {
  await runAgentBrowser(["--session", session.sessionName, "wait", "--fn", expression], {
    signal: options.signal,
    timeoutMs: options.timeoutMs ?? DEFAULT_UI_WAIT_MS,
  });
}

function waitAborted({ signal }: WaitUntilOptions): boolean {
  return signal?.aborted === true;
}

/**
 * Multi-phase wait for conditions that must survive cross-origin/route navigation,
 * stream progress updates, or fail fast on explicit provider error banners.
 * Retries only transient navigation/context errors; all other errors fail immediately.
 */
export async function waitUntil<T>(
  check: () => Promise<T | undefined>,
  options: WaitUntilOptions,
): Promise<T> {
  const deadline = Date.now() + options.timeoutMs;

  while (Date.now() < deadline) {
    if (waitAborted(options)) {
      throw new Error(`Aborted while waiting for ${options.description}`);
    }
    try {
      const value = await check();
      if (value !== undefined) {
        return value;
      }
    } catch (error) {
      if (waitAborted(options)) {
        throw new Error(`Aborted while waiting for ${options.description}`, { cause: error });
      }
      if (!isTransientNavigationError(error)) {
        throw error;
      }
    }
    await sleep(options.pollMs, undefined, { signal: options.signal });
  }

  throw new Error(
    `Timed out waiting for ${options.description} after ${Math.round(options.timeoutMs / 1000)}s`,
  );
}

export function isSendAccepted(args: {
  isFollowUp: boolean;
  preSendUrl: string;
  currentUrl: string;
  isGenerating: boolean;
  hasNewTurn: boolean;
}): boolean {
  if (args.isGenerating || args.hasNewTurn) {
    return true;
  }
  if (args.isFollowUp) {
    return false;
  }
  return args.currentUrl !== args.preSendUrl && /\/c\//.test(args.currentUrl);
}

export function isTurnComplete(args: {
  isGenerating: boolean;
  hasNewTurn: boolean;
  copyReady: boolean;
  latestText: string;
  latestArtifactCount: number;
  errorBanner?: string | undefined;
}): boolean {
  return (
    !args.isGenerating &&
    (args.errorBanner ?? "") === "" &&
    args.hasNewTurn &&
    args.copyReady &&
    (args.latestText.length > 0 || args.latestArtifactCount > 0)
  );
}

/** Page-side function: read sibling markdown blocks without repeating nested wrappers. */
export const READ_TURN_MARKDOWN_JS = String.raw`(container, selector) => {
  if (!container) return "";
  const blocks = Array.from(container.querySelectorAll(selector));
  const topLevel = blocks.filter((block) => !blocks.includes(block.parentElement?.closest(selector)));
  return (topLevel.length ? topLevel : [container])
    .map((block) => (block.innerText || block.textContent || "").trim())
    .filter(Boolean)
    .join("\n\n");
}`;

type PageReadinessState = "ready" | "login_required" | "challenge" | "outage" | "loading";

const CHALLENGE_RE =
  /verify you are human|just a moment\.\.\.|checking your browser|cloudflare|security check|human verification|complete the captcha/i;
const OUTAGE_RE =
  /bad gateway|service unavailable|temporarily unavailable|\b50[234]\b|we're experiencing exceptionally high demand|at capacity|overloaded|too many requests|rate limit exceeded/i;
const UPLOAD_ERROR_RE =
  /unable to upload|could not upload|failed upload|upload failed|files\.oaiusercontent\.com|please ensure your network settings allow access to this site|too large|unsupported(?:\s+file)?|file\s+.*failed/i;

export function classifyPageReadiness(info: {
  authenticated: boolean;
  authReason?: string | undefined;
  url?: string;
  bodyText: string;
  hasComposer: boolean;
  hasModelButton: boolean;
}): PageReadinessState {
  // Authenticated pages with rendered composer + model controls are live app views, never interstitials.
  if (info.authenticated && info.hasComposer && info.hasModelButton) {
    return "ready";
  }
  if (CHALLENGE_RE.test(info.bodyText)) {
    return "challenge";
  }
  if (
    info.authReason === "login_required" ||
    (info.authReason === "redirected" &&
      typeof info.url === "string" &&
      /^https?:\/\//i.test(info.url.trim()))
  ) {
    return "login_required";
  }
  if (OUTAGE_RE.test(info.bodyText)) {
    return "outage";
  }
  return "loading";
}

export function detectUploadErrorText(info: {
  formText: string;
  newAlerts: ReadonlyArray<string>;
}): string | undefined {
  for (const alert of info.newAlerts) {
    const trimmed = alert.trim();
    if (UPLOAD_ERROR_RE.test(trimmed)) {
      return trimmed;
    }
  }
  for (const line of info.formText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (UPLOAD_ERROR_RE.test(trimmed)) {
      return trimmed;
    }
  }
  return undefined;
}

async function sha256File(
  filePath: string,
  signal: AbortSignal,
): Promise<{ bytes: number; sha256: string }> {
  signal.throwIfAborted();
  const hash = createHash("sha256");
  let bytes = 0;
  const sink = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length;
      hash.update(chunk);
      callback();
    },
  });
  await pipeline(createReadStream(filePath), sink, { signal });
  return { bytes, sha256: hash.digest("hex") };
}

export async function inspectDownloadedArtifact(
  path: string,
  name: string,
  signal: AbortSignal,
): Promise<{ artifact: DownloadedArtifact } | { warning: string }> {
  signal.throwIfAborted();
  try {
    if (!(await stat(path)).isFile()) {
      return { warning: `Download did not create a regular file for "${name}".` };
    }
  } catch (error) {
    signal.throwIfAborted();
    if (hasErrorCode(error, "ENOENT")) {
      return { warning: `Download command completed without writing "${name}".` };
    }
    return { warning: `Could not inspect downloaded artifact "${name}": ${String(error)}` };
  }
  try {
    return { artifact: { name, path, ...(await sha256File(path, signal)) } };
  } catch (error) {
    signal.throwIfAborted();
    return { warning: `Could not hash downloaded artifact "${name}": ${String(error)}` };
  }
}

export function sanitizeArtifactName(
  rawName: string,
  index: number,
  usedNames: Set<string>,
): string {
  const segments = rawName
    .trim()
    .split(/[\\/]+/)
    .filter(Boolean);
  const lastSegment = segments[segments.length - 1] ?? "";
  const base = basename(lastSegment)
    .replace(/[^A-Za-z0-9._ -]/g, "_")
    .replace(/^\.+/, "")
    .trim();
  const initial = base !== "" ? base : `artifact-${index + 1}.bin`;
  if (!usedNames.has(initial)) {
    usedNames.add(initial);
    return initial;
  }
  const ext = extname(initial);
  const stem = ext !== "" ? initial.slice(0, -ext.length) : initial;
  let suffix = 2;
  while (usedNames.has(`${stem}-${suffix}${ext}`)) {
    suffix += 1;
  }
  const unique = `${stem}-${suffix}${ext}`;
  usedNames.add(unique);
  return unique;
}

function providerUrl(rawUrl: string, provider: OracleProvider): URL | undefined {
  const url = URL.parse(rawUrl);
  if (url?.protocol === "https:" && url.origin === new URL(getProviderSpec(provider).url).origin) {
    return url;
  }
  return undefined;
}

export function extractChatGptConversation(rawUrl: string): Conversation | undefined {
  const parsed = providerUrl(rawUrl, "chatgpt");
  if (!parsed) {
    return undefined;
  }
  const conversationId = parsed.pathname.match(/\/c\/([A-Za-z0-9_-]+)/)?.[1];
  return conversationId === undefined
    ? { chatUrl: parsed.href }
    : { chatUrl: `${parsed.origin}/c/${conversationId}`, conversationId };
}

export function canonicalizeGrokUrl(rawUrl: string): Conversation | undefined {
  const parsed = providerUrl(rawUrl, "grok");
  if (!parsed) {
    return undefined;
  }
  parsed.searchParams.delete("rid");
  const match = parsed.pathname.match(/\/(c|chat)\/([A-Za-z0-9_-]+)/i);
  const prefix = match?.[1]?.toLowerCase();
  const conversationId = match?.[2];
  if (prefix !== undefined && conversationId !== undefined) {
    return {
      chatUrl: `${parsed.origin}/${prefix}/${conversationId}`,
      conversationId,
    };
  }
  return { chatUrl: parsed.href };
}

export async function captureArtifactsOrWarn(
  runCapture: () => Promise<{ artifacts: DownloadedArtifact[]; warnings: string[] }>,
  signal: AbortSignal,
  log: (line: string) => Promise<void>,
): Promise<{ artifacts: DownloadedArtifact[]; warnings: string[] }> {
  try {
    return await runCapture();
  } catch (error) {
    if (signal.aborted) {
      throw error;
    }
    const message = error instanceof Error ? error.message : String(error);
    const warning = `Artifact capture failed (response preserved): ${message}`;
    await log(warning);
    return { artifacts: [], warnings: [warning] };
  }
}

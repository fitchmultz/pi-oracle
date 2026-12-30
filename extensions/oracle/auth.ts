import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { chmod, mkdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { BrowserSession, ensureChromeInstalled } from "./browser.ts";
import { resolveAuthProfileDir, trimmedString } from "./browser-config.ts";
import {
  getOracleDataDir,
  getOracleStateDir,
  getOracleStateMetaPath,
  getOracleStatePath,
  getProviderSpec,
  hasErrorCode,
  isRecord,
  type OracleConfig,
  type OracleProvider,
  type ProviderSpec,
} from "./config.ts";
import {
  acquireExclusiveProcessLock,
  releaseExclusiveProcessLock,
  writeJsonAtomic,
} from "./jobs.ts";
import { syncDirectory, syncFile } from "./persistence.ts";

interface ProviderAuthMeta {
  provider: OracleProvider;
  authenticatedAt: string;
  userAgent?: string | undefined;
  accountHint?: string | undefined;
}

interface ProviderAuthProbe {
  authenticated: boolean;
  userAgent?: string;
  accountHint?: string;
  reason?: string;
}

export function authProbeFields(value: unknown): ProviderAuthProbe {
  if (!isRecord(value)) {
    return { authenticated: false };
  }
  return {
    authenticated: value["authenticated"] === true,
    ...(typeof value["userAgent"] === "string" ? { userAgent: value["userAgent"] } : {}),
    ...(typeof value["accountHint"] === "string" ? { accountHint: value["accountHint"] } : {}),
    ...(typeof value["reason"] === "string" ? { reason: value["reason"] } : {}),
  };
}

interface AuthenticateResult extends ProviderAuthMeta {
  statePath: string;
}

interface AuthenticateOptions {
  agentDir?: string;
  signal?: AbortSignal;
  onStatus?: (message: string) => void;
}

const TRANSIENT_NAV_ERROR =
  /Inspected target navigated or closed|Execution context was destroyed|Cannot find context with specified id/i;

export function isTransientNavigationError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return TRANSIENT_NAV_ERROR.test(message);
}

export function hasProviderAuthState(provider: OracleProvider, agentDir?: string): boolean {
  const statePath = getOracleStatePath(provider, agentDir);
  try {
    const stats = statSync(statePath);
    return stats.isFile() && stats.size > 2;
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) {
      return false;
    }
    throw new Error(`Could not inspect ${provider} auth state at ${statePath}.`, { cause: error });
  }
}

export function readProviderAuthMeta(
  provider: OracleProvider,
  agentDir?: string,
): ProviderAuthMeta | undefined {
  const metaPath = getOracleStateMetaPath(provider, agentDir);
  let text: string;
  try {
    text = readFileSync(metaPath, "utf8");
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) {
      return undefined;
    }
    throw new Error(`Could not read ${provider} auth metadata at ${metaPath}.`, { cause: error });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
    return undefined;
  }
  if (
    !isRecord(parsed) ||
    parsed["provider"] !== provider ||
    typeof parsed["authenticatedAt"] !== "string"
  ) {
    return undefined;
  }
  return {
    provider,
    authenticatedAt: parsed["authenticatedAt"],
    userAgent: trimmedString(parsed["userAgent"]),
    accountHint: trimmedString(parsed["accountHint"]),
  };
}

function getAuthProfileDir(provider: OracleProvider, agentDir?: string): string {
  return join(getOracleDataDir(agentDir), "profiles", provider);
}

export function getAuthLockPath(provider: OracleProvider, agentDir?: string): string {
  return join(getOracleStateDir(agentDir), `${provider}.auth.lock`);
}

export async function probeProviderAuthInPage(
  session: BrowserSession,
  provider: OracleProvider,
  signal?: AbortSignal,
): Promise<unknown> {
  if (provider === "chatgpt") {
    return session.evalJson(
      `(async () => {
        const onOrigin = location.protocol === "https:" && location.hostname === "chatgpt.com";
        if (!onOrigin) return JSON.stringify({ authenticated: false, reason: "redirected" });
        const hasLoginBtn = Array.from(document.querySelectorAll("button, a")).some((el) =>
          /^Log in$/i.test((el.textContent || "").trim())
        );
        const hasComposer = Boolean(
          document.querySelector('[aria-label="Ask ChatGPT"], [aria-label="Chat with ChatGPT"], #prompt-textarea, [contenteditable="true"]')
        );
        const hasModelBtn = Boolean(document.querySelector('button[aria-label="Select ChatGPT model"]'));
        const sess = await fetch("/api/auth/session", { credentials: "include" })
          .then(async (r) => ({ status: r.status, data: await r.json().catch(() => ({})) }))
          .catch(() => ({ status: 0, data: {} }));
        const email = typeof sess.data?.user?.email === "string" ? sess.data.user.email : undefined;
        const hasToken = typeof sess.data?.accessToken === "string" && sess.data.accessToken.length > 0;
        const authenticated = sess.status === 200 && Boolean(email) && hasToken && !hasLoginBtn && (hasComposer || hasModelBtn);
        return JSON.stringify({
          authenticated,
          userAgent: navigator.userAgent,
          accountHint: email,
          reason: authenticated ? undefined : (hasLoginBtn ? "login_required" : "waiting_for_session"),
        });
      })()`,
      { signal },
    );
  }

  return session.evalJson(
    `(() => {
      if (location.protocol !== "https:" || location.hostname !== "grok.com") {
        return JSON.stringify({ authenticated: false, reason: "redirected" });
      }
      const accountBtn = document.querySelector('button[aria-label^="Account menu"]');
      const hasSignIn = Array.from(document.querySelectorAll("a, button")).some((el) =>
        /^(Sign in|Log in)$/i.test((el.textContent || "").trim())
      );
      const hasComposer = Boolean(
        document.querySelector('[aria-label="Message Grok"], [aria-label="Ask Grok anything"], [contenteditable="true"], textarea')
      );
      const authenticated = Boolean(accountBtn) && !hasSignIn && hasComposer;
      return JSON.stringify({
        authenticated,
        userAgent: navigator.userAgent,
        accountHint: accountBtn?.getAttribute("aria-label") || undefined,
        reason: authenticated ? undefined : (hasSignIn ? "login_required" : "waiting_for_session"),
      });
    })()`,
    { signal },
  );
}

function handleProbeError(error: unknown, label: string, signal?: AbortSignal): void {
  if (signal?.aborted === true) {
    throw new Error(`${label} authentication cancelled.`, { cause: error });
  }
  if (error instanceof SyntaxError) {
    throw new Error(`Could not check ${label} sign-in: agent-browser returned invalid JSON.`, {
      cause: error,
    });
  }
  if (isTransientNavigationError(error)) {
    return;
  }
  const message = error instanceof Error ? error.message : String(error);
  if (
    /(?:browser|page|tab|target) (?:was |has been )?closed|no page|(?:^|\s)session.*not found|disconnected/i.test(
      message,
    )
  ) {
    throw new Error(`The ${label} sign-in window was closed before authentication completed.`, {
      cause: error,
    });
  }
  throw new Error(`Could not check ${label} sign-in: ${message}`, { cause: error });
}

async function waitForProviderAuth(
  session: BrowserSession,
  spec: ProviderSpec,
  auth: OracleConfig["auth"],
  options: AuthenticateOptions,
): Promise<ProviderAuthProbe> {
  const { signal } = options;
  const deadline = Date.now() + auth.timeoutMs;
  let prompt = options.onStatus;
  while (Date.now() < deadline) {
    if (signal?.aborted === true) {
      throw new Error(`${spec.label} authentication cancelled.`);
    }
    let probe: ProviderAuthProbe | undefined;
    try {
      const raw = await probeProviderAuthInPage(session, spec.provider, signal);
      if (!isRecord(raw) || typeof raw["authenticated"] !== "boolean") {
        throw new Error("Invalid authentication result from agent-browser.");
      }
      probe = authProbeFields(raw);
    } catch (error) {
      handleProbeError(error, spec.label, signal);
    }
    if (probe?.authenticated === true) {
      return probe;
    }
    if (probe && prompt) {
      const notify = prompt;
      prompt = undefined;
      notify(`Waiting for ${spec.label} sign-in in the open browser window...`);
    }
    await sleep(auth.pollMs, undefined, { signal });
  }
  throw new Error(
    `Timed out waiting for ${spec.label} sign-in after ${Math.round(auth.timeoutMs / 1000)}s. Rerun /oracle-auth ${spec.provider}.`,
  );
}

export async function authenticateProvider(
  provider: OracleProvider,
  config: OracleConfig,
  options: AuthenticateOptions = {},
): Promise<AuthenticateResult> {
  const { agentDir, signal, onStatus } = options;
  const spec = getProviderSpec(provider);
  const profileDir = getAuthProfileDir(provider, agentDir);
  const statePath = getOracleStatePath(provider, agentDir);
  const metaPath = getOracleStateMetaPath(provider, agentDir);
  const lockPath = getAuthLockPath(provider, agentDir);

  const lock = await acquireExclusiveProcessLock(lockPath);
  if (!lock) {
    throw new Error(
      `Another ${spec.label} authentication session is already in progress. Complete or close it first.`,
    );
  }

  let session: BrowserSession | undefined;
  let failed = false;
  let persisted = false;
  try {
    await ensureChromeInstalled({ signal });
    const effectiveProfileDir = resolveAuthProfileDir(profileDir);
    const hasProfile = effectiveProfileDir !== undefined && effectiveProfileDir !== "";
    if (hasProfile) {
      await mkdir(effectiveProfileDir, { recursive: true, mode: 0o700 });
    }
    await mkdir(dirname(statePath), { recursive: true, mode: 0o700 });

    session = new BrowserSession(`oracle-auth-${provider}-${randomUUID().slice(0, 8)}`, {
      ...(hasProfile ? { profileDir: effectiveProfileDir } : {}),
      headed: true,
      executablePath: config.browser.executablePath,
      userAgent: config.browser.userAgent,
      args: config.browser.args,
      idleTimeout: "0",
    });

    onStatus?.(`Opening ${spec.label} in an isolated browser window...`);
    await session.open(spec.url, { signal });

    const verifiedProbe = await waitForProviderAuth(session, spec, config.auth, options);

    // Persist auth state outside the retry loop so filesystem/save errors fail immediately.
    const tempState = `${statePath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
    try {
      await session.stateSave(tempState, { signal });
      await chmod(tempState, 0o600);
      await syncFile(tempState);
      await rename(tempState, statePath);
      await syncDirectory(dirname(statePath));
    } catch (error) {
      await rm(tempState, { force: true }).catch(() => undefined);
      throw error;
    }

    const authenticatedAt = new Date().toISOString();
    const userAgent = config.browser.userAgent ?? verifiedProbe.userAgent;
    const meta: ProviderAuthMeta = {
      provider,
      authenticatedAt,
      userAgent,
      accountHint: verifiedProbe.accountHint,
    };
    await writeJsonAtomic(metaPath, meta);
    persisted = true;

    return { ...meta, statePath };
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try {
      if (failed || persisted) {
        await session?.close().catch((error: unknown) => {
          console.error(`Could not close ${spec.label} authentication browser:`, error);
        });
      } else {
        await session?.close();
      }
    } finally {
      await releaseExclusiveProcessLock(lockPath, lock.nonce);
    }
  }
}

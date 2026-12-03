import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { chmod, mkdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { BrowserSession, ensureChromeInstalled, resolveAuthProfileDir } from "./browser.ts";
import {
  getOracleDataDir,
  getOracleStateDir,
  getOracleStateMetaPath,
  getOracleStatePath,
  getProviderSpec,
  type OracleConfig,
  type OracleProvider,
} from "./config.ts";
import { acquireExclusiveProcessLock, releaseExclusiveProcessLock, writeJsonAtomic } from "./jobs.ts";

export interface ProviderAuthMeta {
  provider: OracleProvider;
  authenticatedAt: string;
  userAgent?: string;
  accountHint?: string;
}

export interface ProviderAuthProbe {
  authenticated: boolean;
  userAgent?: string;
  accountHint?: string;
  reason?: string;
}

export interface AuthenticateResult {
  provider: OracleProvider;
  statePath: string;
  authenticatedAt: string;
  userAgent?: string;
  accountHint?: string;
}

export interface AuthenticateOptions {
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
  if (!existsSync(statePath)) return false;
  try {
    return statSync(statePath).size > 2;
  } catch {
    return false;
  }
}

export function readProviderAuthMeta(provider: OracleProvider, agentDir?: string): ProviderAuthMeta | undefined {
  const metaPath = getOracleStateMetaPath(provider, agentDir);
  if (!existsSync(metaPath)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(metaPath, "utf8")) as Partial<ProviderAuthMeta>;
    if (parsed.provider !== provider || typeof parsed.authenticatedAt !== "string") return undefined;
    return {
      provider,
      authenticatedAt: parsed.authenticatedAt,
      userAgent: typeof parsed.userAgent === "string" && parsed.userAgent.trim() ? parsed.userAgent.trim() : undefined,
      accountHint:
        typeof parsed.accountHint === "string" && parsed.accountHint.trim() ? parsed.accountHint.trim() : undefined,
    };
  } catch {
    return undefined;
  }
}

export function getAuthProfileDir(provider: OracleProvider, agentDir?: string): string {
  return join(getOracleDataDir(agentDir), "profiles", provider);
}

export function getAuthLockPath(provider: OracleProvider, agentDir?: string): string {
  return join(getOracleStateDir(agentDir), `${provider}.auth.lock`);
}

export async function probeProviderAuthInPage(
  session: BrowserSession,
  provider: OracleProvider,
  signal?: AbortSignal,
): Promise<ProviderAuthProbe> {
  if (provider === "chatgpt") {
    return session.evalJson<ProviderAuthProbe>(
      `(async () => {
        const onOrigin =
          location.protocol === "https:" &&
          (location.hostname === "chatgpt.com" || location.hostname === "chat.openai.com");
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

  return session.evalJson<ProviderAuthProbe>(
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
    throw new Error(`Another ${spec.label} authentication session is already in progress. Complete or close it first.`);
  }

  let session: BrowserSession | undefined;
  try {
    await ensureChromeInstalled({ signal });
    const effectiveProfileDir = resolveAuthProfileDir(profileDir);
    if (effectiveProfileDir) {
      await mkdir(effectiveProfileDir, { recursive: true, mode: 0o700 });
    }
    await mkdir(dirname(statePath), { recursive: true, mode: 0o700 });

    session = new BrowserSession(`oracle-auth-${provider}-${randomUUID().slice(0, 8)}`, {
      ...(effectiveProfileDir ? { profileDir: effectiveProfileDir } : {}),
      headed: true,
      executablePath: config.browser.executablePath,
      userAgent: config.browser.userAgent,
      args: config.browser.args,
      idleTimeout: "0",
    });

    onStatus?.(`Opening ${spec.label} in an isolated browser window...`);
    await session.open(spec.url, { signal });

    const deadline = Date.now() + config.auth.timeoutMs;
    let promptedUser = false;
    let verifiedProbe: ProviderAuthProbe | undefined;

    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error(`${spec.label} authentication cancelled.`);

      try {
        const probe = await probeProviderAuthInPage(session, provider, signal);
        if (probe.authenticated) {
          verifiedProbe = probe;
          break;
        }
        if (!promptedUser) {
          promptedUser = true;
          onStatus?.(`Waiting for ${spec.label} sign-in in the open browser window...`);
        }
      } catch (error) {
        if (signal?.aborted) throw new Error(`${spec.label} authentication cancelled.`);
        if (!isTransientNavigationError(error)) {
          const message = error instanceof Error ? error.message : String(error);
          if (/browser closed|no page|session.*not found|disconnected/i.test(message)) {
            throw new Error(`The ${spec.label} sign-in window was closed before authentication completed.`);
          }
        }
      }

      await sleep(config.auth.pollMs, undefined, { signal });
    }

    if (!verifiedProbe) {
      throw new Error(
        `Timed out waiting for ${spec.label} sign-in after ${Math.round(config.auth.timeoutMs / 1000)}s. Rerun /oracle-auth ${provider}.`,
      );
    }

    // Persist auth state outside the retry loop so filesystem/save errors fail immediately.
    const tempState = `${statePath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
    try {
      await session.stateSave(tempState, { signal });
      await chmod(tempState, 0o600);
      await rename(tempState, statePath);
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

    return {
      provider,
      statePath,
      authenticatedAt,
      userAgent,
      accountHint: verifiedProbe.accountHint,
    };
  } finally {
    try {
      if (session) await session.close().catch(() => undefined);
    } finally {
      await releaseExclusiveProcessLock(lockPath, lock.nonce);
    }
  }
}

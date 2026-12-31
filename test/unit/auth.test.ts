import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  authenticateProvider,
  authProbeFields,
  getAuthLockPath,
  hasProviderAuthState,
  isTransientNavigationError,
  readProviderAuthMeta,
} from "../../extensions/oracle/auth.ts";
import { BrowserSession } from "../../extensions/oracle/browser.ts";
import {
  DEFAULT_ORACLE_CONFIG,
  getOracleStateMetaPath,
  getOracleStatePath,
} from "../../extensions/oracle/config.ts";
import {
  acquireExclusiveProcessLock,
  releaseExclusiveProcessLock,
} from "../../extensions/oracle/process.ts";
import { setTestEnv, testDir } from "../support.ts";

await test("only a boolean sign-in result and string profile fields are trusted", () => {
  assert.deepEqual(authProbeFields({ authenticated: "false", accountHint: {}, userAgent: 1 }), {
    authenticated: false,
  });
  const valid = { authenticated: true, accountHint: "account", userAgent: "agent" };
  assert.deepEqual(authProbeFields(valid), valid);
});

await test("auth probes fail immediately on closed tabs, CLI failures, and malformed results", async (t) => {
  const root = await testDir(t, "oracle-auth-probe-");
  setTestEnv(t, "PI_ORACLE_DATA_DIR", root);
  setTestEnv(t, "PI_ORACLE_AGENT_BROWSER_BIN", "/usr/bin/true");
  const config = { ...DEFAULT_ORACLE_CONFIG, auth: { pollMs: 5, timeoutMs: 100 } };

  for (const [result, expected] of [
    [new Error("Target page closed"), /sign-in window was closed/],
    [new Error("Tab closed"), /sign-in window was closed/],
    [
      new Error("agent-browser exited 1 (--session oracle-auth-chatgpt eval): command not found"),
      /ChatGPT.*agent-browser exited 1.*command not found/,
    ],
    ["{", /ChatGPT.*invalid JSON/i],
    ["undefined", /ChatGPT.*invalid/i],
  ] as const) {
    await t.test(String(result), async (subtest) => {
      const probe = subtest.mock.method(BrowserSession.prototype, "evalRaw", async () => {
        if (result instanceof Error) {
          throw result;
        }
        return result;
      });
      await assert.rejects(authenticateProvider("chatgpt", config), expected);
      assert.equal(probe.mock.callCount(), 1);
      assert.equal(existsSync(getAuthLockPath("chatgpt")), false);
    });
  }
});

await test("auth helpers read saved state/meta, reject directories, enforce lock exclusion, and classify transient errors", async (t) => {
  const root = await testDir(t, "oracle-auth-state-");
  setTestEnv(t, "PI_ORACLE_DATA_DIR", join(root, "oracle-data"));

  assert.equal(hasProviderAuthState("chatgpt"), false);
  assert.equal(readProviderAuthMeta("chatgpt"), undefined);

  const statePath = getOracleStatePath("chatgpt");
  const metaPath = getOracleStateMetaPath("chatgpt");
  await mkdir(join(root, "oracle-data", "state"), { recursive: true });
  await writeFile(statePath, JSON.stringify({ cookies: [{ name: "sid", value: "1" }] }));
  await writeFile(
    metaPath,
    JSON.stringify({
      provider: "chatgpt",
      authenticatedAt: "2026-11-30T15:00:00.000Z",
      userAgent: "Mozilla/5.0 TestChrome/158",
      accountHint: "user@example.com",
    }),
  );

  assert.equal(hasProviderAuthState("chatgpt"), true);
  const meta = readProviderAuthMeta("chatgpt");
  assert.equal(meta?.accountHint, "user@example.com");
  assert.equal(meta.userAgent, "Mozilla/5.0 TestChrome/158");

  await mkdir(getOracleStatePath("grok"), { recursive: true });
  await mkdir(getOracleStateMetaPath("grok"), { recursive: true });
  assert.equal(hasProviderAuthState("grok"), false);
  assert.throws(() => readProviderAuthMeta("grok"), /Could not read grok auth metadata/);

  const lock = await acquireExclusiveProcessLock(getAuthLockPath("chatgpt"));
  assert.ok(lock);
  try {
    await assert.rejects(
      () => authenticateProvider("chatgpt", DEFAULT_ORACLE_CONFIG),
      /already in progress/i,
    );
  } finally {
    await releaseExclusiveProcessLock(getAuthLockPath("chatgpt"), lock.nonce);
  }

  assert.equal(isTransientNavigationError(new Error("Execution context was destroyed")), true);
  assert.equal(isTransientNavigationError(new Error("Inspected target navigated or closed")), true);
  assert.equal(isTransientNavigationError(new Error("Browser closed by user")), false);
});

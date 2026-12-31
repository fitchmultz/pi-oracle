import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  DEFAULT_ORACLE_CONFIG,
  MAX_TIMER_MS,
  getOracleJobsDir,
  getOracleStatePath,
  getProviderSpec,
  loadOracleConfig,
  normalizeChatGptTier,
  normalizeGrokMode,
  normalizeProvider,
} from "../../extensions/oracle/config.ts";
import { setTestEnv, testDir } from "../support.ts";

async function configFixture(t: TestContext) {
  const root = await testDir(t, "oracle-config-");
  const agentDir = join(root, "agent");
  const projectDir = join(root, "project");
  const projectConfigDir = join(projectDir, ".pi");
  await mkdir(agentDir);
  await mkdir(projectConfigDir, { recursive: true });
  return {
    load: (projectTrusted?: boolean) =>
      loadOracleConfig(projectDir, {
        agentDir,
        ...(projectTrusted === undefined ? {} : { projectTrusted }),
      }),
    writeGlobal: (value: unknown) =>
      writeFile(join(agentDir, "oracle.json"), JSON.stringify(value)),
    writeProject: (value: unknown) =>
      writeFile(join(projectConfigDir, "oracle.json"), JSON.stringify(value)),
  };
}

await test("provider, tier, and mode inputs normalize canonical names and reject aliases", () => {
  assert.equal(normalizeProvider(" ChatGPT "), "chatgpt");
  assert.equal(normalizeProvider("GROK"), "grok");
  assert.equal(normalizeProvider(undefined, "grok"), "grok");
  for (const invalid of ["openai", "x.ai", "xai", "chat gpt", "claude"]) {
    assert.throws(() => normalizeProvider(invalid), /Unknown provider/);
  }
  for (const tier of ["instant", "medium", "high", "extra_high", "pro"]) {
    assert.equal(normalizeChatGptTier(tier), tier);
  }
  assert.throws(() => normalizeChatGptTier("turbo_max"), /Unknown ChatGPT tier/);
  for (const mode of ["auto", "fast", "expert", "build", "heavy"]) {
    assert.equal(normalizeGrokMode(mode.toUpperCase()), mode);
  }
  for (const invalid of ["SuperGrok Heavy", "ultra"]) {
    assert.throws(() => normalizeGrokMode(invalid), /Unknown Grok mode/);
  }
});

await test("only trusted projects can override safe global configuration", async (t) => {
  const { load, writeGlobal, writeProject } = await configFixture(t);
  const global = {
    defaults: { provider: "chatgpt", chatgptTier: "extra_high", grokMode: "heavy" },
    browser: { runMode: "headed", maxConcurrentJobs: 3, args: ["--global"] },
    auth: { timeoutMs: 120_000 },
  };
  await writeGlobal(global);
  await writeProject({
    defaults: { provider: "grok", grokMode: "fast" },
    browser: { runMode: "headless", executablePath: "untrusted-chrome", args: ["--project"] },
    auth: { timeoutMs: 1 },
    artifacts: { capture: false },
  });

  const untrusted = load();
  assert.deepEqual(load(false), untrusted);
  assert.deepEqual(untrusted.defaults, global.defaults);
  assert.partialDeepStrictEqual(untrusted.browser, global.browser);
  assert.equal(untrusted.auth.timeoutMs, global.auth.timeoutMs);
  assert.equal(untrusted.artifacts.capture, true);
  const trusted = load(true);
  assert.deepEqual(trusted.defaults, { ...global.defaults, provider: "grok", grokMode: "fast" });
  assert.equal(trusted.artifacts.capture, false);
  assert.deepEqual(trusted.browser, untrusted.browser);
  assert.deepEqual(trusted.auth, untrusted.auth);
});

await test("global and trusted project timers cannot overflow Node's 32-bit timer range", async (t) => {
  const { load, writeGlobal, writeProject } = await configFixture(t);
  const worker = { pollMs: MAX_TIMER_MS, completionTimeoutMs: MAX_TIMER_MS };
  const auth = { pollMs: MAX_TIMER_MS, timeoutMs: MAX_TIMER_MS };
  await writeGlobal({ worker, auth });
  assert.deepEqual(load().worker, worker);
  assert.deepEqual(load().auth, auth);

  for (const [write, section, fields] of [
    [writeGlobal, "worker", Object.keys(worker)],
    [writeGlobal, "auth", Object.keys(auth)],
    [writeProject, "worker", Object.keys(worker)],
  ] as const) {
    for (const field of fields) {
      await write({ [section]: { [field]: MAX_TIMER_MS + 1 } });
      assert.throws(
        () => load(true),
        new RegExp(`${section}\\.${field} must not exceed 2147483647 ms`),
      );
    }
    await write({});
  }
});

await test("loaded config edits cannot mutate defaults or redirect shared provider endpoints", async (t) => {
  const { load } = await configFixture(t);
  const original = load();
  assert.deepEqual(original, DEFAULT_ORACLE_CONFIG);
  const changed = load();
  changed.defaults.provider = "grok";
  changed.browser.args.push("--fixture");
  assert.deepEqual(load(), original);
  assert.throws(() => DEFAULT_ORACLE_CONFIG.browser.args.push("--untrusted"), TypeError);
  for (const provider of ["chatgpt", "grok"] as const) {
    assert.throws(() => {
      getProviderSpec(provider).url = "https://untrusted.example/";
    }, TypeError);
  }
});

await test("data and jobs overrides take precedence over the tilde-expanded agent directory", async (t) => {
  const root = await testDir(t, "oracle-config-paths-");
  const data = join(root, "data");
  const jobs = join(root, "jobs");
  setTestEnv(t, "PI_ORACLE_DATA_DIR", undefined);
  setTestEnv(t, "PI_ORACLE_JOBS_DIR", undefined);
  setTestEnv(t, "PI_CODING_AGENT_DIR", "~/custom-oracle-agent");
  assert.equal(getOracleJobsDir(), join(homedir(), "custom-oracle-agent", "oracle", "jobs"));

  process.env["PI_ORACLE_DATA_DIR"] = data;
  assert.equal(getOracleStatePath("chatgpt"), join(data, "state", "chatgpt.json"));
  assert.equal(getOracleJobsDir(), join(data, "jobs"));

  process.env["PI_ORACLE_JOBS_DIR"] = jobs;
  assert.equal(getOracleJobsDir(), jobs);
  assert.equal(getOracleStatePath("chatgpt"), join(data, "state", "chatgpt.json"));
});

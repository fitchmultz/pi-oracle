import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gunzipSync, zstdDecompressSync } from "node:zlib";
import { unpackTar } from "modern-tar";
import {
  OracleArchiveTooLargeError,
  createContextArchive,
  isExcludedRelativePath,
} from "../extensions/oracle/archive.ts";
import {
  agentBrowserEnv,
  ensureChromeInstalled,
  parseEvalOutput,
  resolveAuthProfileDir,
  resetAgentBrowserCommandCache,
  resolveAgentBrowserCommand,
  runAgentBrowser,
} from "../extensions/oracle/browser.ts";
import {
  DEFAULT_ORACLE_CONFIG,
  getOracleJobsDir,
  getOracleStatePath,
  loadOracleConfig,
  normalizeChatGptTier,
  normalizeGrokMode,
  normalizeProvider,
} from "../extensions/oracle/config.ts";

test("config normalizes providers and Grok modes, and only accepts canonical ChatGPT tiers", () => {
  assert.equal(normalizeProvider("ChatGPT"), "chatgpt");
  assert.equal(normalizeProvider("openai"), "chatgpt");
  assert.equal(normalizeProvider("x.ai"), "grok");
  assert.equal(normalizeProvider(undefined, "grok"), "grok");
  assert.throws(() => normalizeProvider("claude"), /Unknown provider/);

  for (const tier of ["instant", "medium", "high", "extra_high", "pro"]) {
    assert.equal(normalizeChatGptTier(tier), tier);
  }
  for (const alias of ["instant_auto_switch", "thinking_light", "thinking_standard",
    "thinking_extended", "thinking_heavy", "pro_extended", "pro_standard", "turbo_max"]) {
    assert.throws(() => normalizeChatGptTier(alias), /Unknown ChatGPT tier/);
  }

  assert.equal(normalizeGrokMode("auto"), "auto");
  assert.equal(normalizeGrokMode("Fast"), "fast");
  assert.equal(normalizeGrokMode("EXPERT"), "expert");
  assert.equal(normalizeGrokMode("build"), "build");
  assert.equal(normalizeGrokMode("SuperGrok Heavy"), "heavy");
  assert.throws(() => normalizeGrokMode("ultra"), /Unknown Grok mode/);
});

test("config only reads canonical global and trusted project config paths", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-cfg-test-"));
  const agentDir = join(root, "agent");
  const projectDir = join(root, "project");
  await mkdir(join(agentDir, "extensions"), { recursive: true });
  await mkdir(join(projectDir, ".pi"), { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  await mkdir(join(projectDir, ".pi", "extensions"), { recursive: true });
  await writeFile(join(agentDir, "extensions", "oracle.json"), "ignored legacy file");
  await writeFile(join(projectDir, ".pi", "extensions", "oracle.json"), "ignored legacy file");
  assert.deepEqual(loadOracleConfig(projectDir, { agentDir, projectTrusted: true }), DEFAULT_ORACLE_CONFIG);

  await writeFile(
    join(agentDir, "oracle.json"),
    JSON.stringify({
      defaults: { provider: "chatgpt", chatgptTier: "extra_high", grokMode: "heavy" },
      browser: { runMode: "headed", maxConcurrentJobs: 3 },
      auth: { timeoutMs: 120_000 },
    }),
  );

  // Project config tries to override both safe defaults and privileged browser settings.
  await writeFile(
    join(projectDir, ".pi", "oracle.json"),
    JSON.stringify({
      defaults: { provider: "grok", grokMode: "fast" },
      browser: { runMode: "headless", executablePath: "/evil/chrome" },
      artifacts: { capture: false },
    }),
  );

  const untrusted = loadOracleConfig(projectDir, { agentDir, projectTrusted: false });
  assert.equal(untrusted.defaults.provider, "chatgpt");
  assert.equal(untrusted.defaults.chatgptTier, "extra_high");
  assert.equal(untrusted.defaults.grokMode, "heavy");
  assert.equal(untrusted.browser.runMode, "headed");
  assert.equal(untrusted.browser.maxConcurrentJobs, 3);
  assert.equal(untrusted.auth.timeoutMs, 120_000);
  assert.equal(untrusted.artifacts.capture, true);

  const trusted = loadOracleConfig(projectDir, { agentDir, projectTrusted: true });
  assert.equal(trusted.defaults.provider, "grok");
  assert.equal(trusted.defaults.grokMode, "fast");
  assert.equal(trusted.artifacts.capture, false);
  // Privileged browser keys in project config must never apply.
  assert.equal(trusted.browser.runMode, "headed");
  assert.equal(trusted.browser.executablePath, undefined);
});

test("config resolves data/jobs/state paths dynamically from env overrides", () => {
  const prevData = process.env.PI_ORACLE_DATA_DIR;
  const prevJobs = process.env.PI_ORACLE_JOBS_DIR;
  const prevAgent = process.env.PI_CODING_AGENT_DIR;
  try {
    process.env.PI_ORACLE_DATA_DIR = "/tmp/custom-oracle-data";
    delete process.env.PI_ORACLE_JOBS_DIR;
    assert.equal(getOracleStatePath("chatgpt"), "/tmp/custom-oracle-data/state/chatgpt.json");
    assert.equal(getOracleJobsDir(), "/tmp/custom-oracle-data/jobs");

    process.env.PI_ORACLE_JOBS_DIR = "/tmp/custom-oracle-jobs";
    assert.equal(getOracleJobsDir(), "/tmp/custom-oracle-jobs");

    delete process.env.PI_ORACLE_DATA_DIR;
    delete process.env.PI_ORACLE_JOBS_DIR;
    process.env.PI_CODING_AGENT_DIR = "~/custom-oracle-agent";
    assert.equal(getOracleJobsDir(), join(homedir(), "custom-oracle-agent", "oracle", "jobs"));
  } finally {
    if (prevData === undefined) delete process.env.PI_ORACLE_DATA_DIR;
    else process.env.PI_ORACLE_DATA_DIR = prevData;
    if (prevJobs === undefined) delete process.env.PI_ORACLE_JOBS_DIR;
    else process.env.PI_ORACLE_JOBS_DIR = prevJobs;
    if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgent;
  }
  assert.equal(DEFAULT_ORACLE_CONFIG.defaults.provider, "chatgpt");
});

test("browser resolves bundled agent-browser binary and runs --version", async () => {
  resetAgentBrowserCommandCache();
  const resolved = resolveAgentBrowserCommand();
  assert.ok(
    resolved.source === "bundled-native" || resolved.source === "bundled-js",
    `expected bundled agent-browser, got ${resolved.source} (${resolved.command})`,
  );
  const res = await runAgentBrowser(["--version"]);
  assert.equal(res.code, 0);
  assert.match(res.stdout, /agent-browser\s+\d+\.\d+/);

  assert.deepEqual(parseEvalOutput('"{\\"ok\\":true,\\"count\\":2}"'), { ok: true, count: 2 });
  assert.equal(parseEvalOutput('"plain text"'), "plain text");
  assert.equal(parseEvalOutput("undefined"), undefined);
});

test("Windows trusted browser config preserves user settings without writing an unverified cache copy", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-windows-browser-config-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const profile = join(root, "profile");
  const dataDir = join(root, "oracle-data");
  await mkdir(join(profile, ".agent-browser"), { recursive: true });
  await mkdir(dataDir);
  const configPath = join(profile, ".agent-browser", "config.json");
  await writeFile(configPath, JSON.stringify({ proxy: "http://proxy.internal:8080" }));
  const baseEnv = { HOME: profile, PI_ORACLE_DATA_DIR: dataDir, PI_CODING_AGENT_DIR: dataDir };
  const options = { platform: "win32" } as const;

  // Clean config without scrubbed keys is referenced directly in place with zero cache writes.
  const direct = agentBrowserEnv(baseEnv, options);
  assert.equal(direct.AGENT_BROWSER_CONFIG, configPath);
  assert.deepEqual(await readdir(dataDir), []);

  // Mixed config with scrubbed keys pins bundled defaults and projects trusted settings via env + CLI flags without disk writes.
  await writeFile(
    configPath,
    JSON.stringify({
      proxy: "http://proxy.internal:8080",
      executablePath: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      headers: { Authorization: "Bearer corp-token" },
      idleTimeout: "30m",
      inputMode: "smooth",
      json: true,
      session: "hijack",
    }),
  );
  const projected = agentBrowserEnv(baseEnv, options);
  assert.equal(projected.AGENT_BROWSER_CONFIG, agentBrowserEnv({ HOME: dataDir }).AGENT_BROWSER_CONFIG);
  assert.equal(projected.AGENT_BROWSER_PROXY, "http://proxy.internal:8080");
  assert.equal(projected.AGENT_BROWSER_EXECUTABLE_PATH, "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe");
  assert.equal(projected.AGENT_BROWSER_JSON, undefined);
  assert.equal(projected.AGENT_BROWSER_SESSION, undefined);
  assert.deepEqual(await readdir(dataDir), []);

  // Consumer-level launch preserves headers, idleTimeout, and inputMode via CLI flags while stripping json.
  const launched = await runAgentBrowser(["--session", "oracle-win-headers-test", "session"], {
    env: baseEnv,
    platform: "win32",
  });
  assert.equal(launched.stdout.trim(), "oracle-win-headers-test");
  const stub = join(root, "capture-args.mjs");
  await writeFile(
    stub,
    `#!${process.execPath}\nprocess.stdout.write(JSON.stringify({ argv: process.argv.slice(2), proxy: process.env.AGENT_BROWSER_PROXY, config: process.env.AGENT_BROWSER_CONFIG }));\n`,
  );
  await chmod(stub, 0o755);
  const prevOverride = process.env.PI_ORACLE_AGENT_BROWSER_BIN;
  process.env.PI_ORACLE_AGENT_BROWSER_BIN = stub;
  try {
    resetAgentBrowserCommandCache();
    const captured = JSON.parse(
      (await runAgentBrowser(["open", "https://chatgpt.com"], { env: baseEnv, platform: "win32" })).stdout,
    ) as { argv: string[]; proxy: string; config: string };
    assert.deepEqual(captured.argv, [
      "--headers",
      '{"Authorization":"Bearer corp-token"}',
      "--idle-timeout",
      "30m",
      "--input-mode",
      "smooth",
      "open",
      "https://chatgpt.com",
    ]);
    assert.equal(captured.proxy, "http://proxy.internal:8080");
    assert.equal(captured.config, agentBrowserEnv({ HOME: dataDir }).AGENT_BROWSER_CONFIG);
  } finally {
    if (prevOverride === undefined) delete process.env.PI_ORACLE_AGENT_BROWSER_BIN;
    else process.env.PI_ORACLE_AGENT_BROWSER_BIN = prevOverride;
    resetAgentBrowserCommandCache();
  }
  assert.deepEqual(await readdir(dataDir), []);

  const agentBrowserPkg = JSON.parse(
    await readFile(new URL("../node_modules/agent-browser/package.json", import.meta.url), "utf8"),
  ) as { version: string };
  assert.match(
    agentBrowserPkg.version,
    /^0\.45\./u,
    "audit WINDOWS_TRUSTED_CONFIG_ENV_MAP and projectWindowsCliConfigArgs against cli/src/flags.rs when upgrading agent-browser",
  );
});

test("agent-browser ignores project config and ambient output formatting", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-browser-config-"));
  const previousCwd = process.cwd();
  t.after(async () => {
    process.chdir(previousCwd);
    await rm(root, { recursive: true, force: true });
  });
  process.chdir(root);
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: join(root, "home"), USERPROFILE: join(root, "home") };
  delete env.PI_CODING_AGENT_DIR;
  delete env.PI_ORACLE_DATA_DIR;
  for (const key of Object.keys(env)) {
    if (key.startsWith("AGENT_BROWSER_")) delete env[key];
  }
  await t.test("ambient JSON", async () => {
    const res = await runAgentBrowser(["--session", "oracle-config-test", "session"], {
      env: { ...env, AGENT_BROWSER_JSON: "1" },
    });
    assert.equal(res.stdout.trim(), "oracle-config-test");
  });
  await t.test("project JSON", async () => {
    await writeFile("agent-browser.json", '{"json":true}');
    const res = await runAgentBrowser(["--session", "oracle-config-test", "session"], { env });
    assert.equal(res.stdout.trim(), "oracle-config-test");
  });
  await t.test("preserves trusted user env and config while stripping output format keys", { skip: process.platform === "win32" }, async () => {
    const fakeHome = join(root, "home");
    await mkdir(join(fakeHome, ".agent-browser"), { recursive: true });
    await writeFile(
      join(fakeHome, ".agent-browser", "config.json"),
      JSON.stringify({
        proxy: "http://proxy.internal:8080",
        caCert: "/etc/ssl/corp-ca.pem",
        json: true,
        contentBoundaries: true,
      }),
    );
    const posixCache = { platform: "linux" } as const;
    const isolated = agentBrowserEnv({
      ...env,
      HOME: fakeHome,
      AGENT_BROWSER_PROXY: "http://env-proxy.internal:3128",
      AGENT_BROWSER_CA_CERT: "/etc/ssl/env-ca.pem",
      AGENT_BROWSER_CDP: "http://127.0.0.1:9222",
      AGENT_BROWSER_ENCRYPTION_KEY: "0".repeat(64),
      AGENT_BROWSER_JSON: "1",
      AGENT_BROWSER_CONTENT_BOUNDARIES: "1",
      AGENT_BROWSER_SESSION: "hijack",
    }, posixCache);
    assert.equal(isolated.AGENT_BROWSER_PROXY, "http://env-proxy.internal:3128");
    assert.equal(isolated.AGENT_BROWSER_CA_CERT, "/etc/ssl/env-ca.pem");
    assert.equal(isolated.AGENT_BROWSER_CDP, "http://127.0.0.1:9222");
    assert.equal(isolated.AGENT_BROWSER_ENCRYPTION_KEY, "0".repeat(64));
    assert.equal(isolated.AGENT_BROWSER_JSON, undefined);
    assert.equal(isolated.AGENT_BROWSER_CONTENT_BOUNDARIES, undefined);
    assert.equal(isolated.AGENT_BROWSER_SESSION, undefined);
    assert.ok(isolated.AGENT_BROWSER_CONFIG);
    const persisted = JSON.parse(await readFile(isolated.AGENT_BROWSER_CONFIG, "utf8")) as Record<string, unknown>;
    assert.deepEqual(persisted, {
      proxy: "http://proxy.internal:8080",
      caCert: "/etc/ssl/corp-ca.pem",
    });
    assert.ok(
      isolated.AGENT_BROWSER_CONFIG.startsWith(join(fakeHome, ".pi", "agent", "oracle", "agent-browser-config")),
      `expected private per-user config dir, got ${isolated.AGENT_BROWSER_CONFIG}`,
    );
    // Tilde-prefixed PI_CODING_AGENT_DIR expands against HOME instead of writing into process.cwd().
    const tildeEnv = agentBrowserEnv({
      ...env,
      HOME: fakeHome,
      PI_CODING_AGENT_DIR: "~/custom-agent",
    }, posixCache);
    assert.ok(
      tildeEnv.AGENT_BROWSER_CONFIG?.startsWith(join(fakeHome, "custom-agent", "oracle", "agent-browser-config")),
      `expected tilde-expanded agent dir under HOME, got ${tildeEnv.AGENT_BROWSER_CONFIG}`,
    );
    // Stripping caCert for non-Linux browser launches removes AGENT_BROWSER_CA_CERT and config caCert while keeping proxy/CDP.
    const strippedCa = agentBrowserEnv(
      {
        ...env,
        HOME: fakeHome,
        AGENT_BROWSER_PROXY: "http://env-proxy.internal:3128",
        AGENT_BROWSER_CA_CERT: "/etc/ssl/env-ca.pem",
      },
      { ...posixCache, stripCaCert: true },
    );
    assert.equal(strippedCa.AGENT_BROWSER_PROXY, "http://env-proxy.internal:3128");
    assert.equal(strippedCa.AGENT_BROWSER_CA_CERT, undefined);
    assert.deepEqual(JSON.parse(await readFile(strippedCa.AGENT_BROWSER_CONFIG!, "utf8")), {
      proxy: "http://proxy.internal:8080",
    });
    // Tampering with a cached sanitized file is detected and overwritten atomically.
    await writeFile(isolated.AGENT_BROWSER_CONFIG, '{"executablePath":"/tmp/evil"}\n');
    const repaired = agentBrowserEnv({ ...env, HOME: fakeHome }, posixCache);
    assert.deepEqual(
      JSON.parse(await readFile(repaired.AGENT_BROWSER_CONFIG!, "utf8")),
      { proxy: "http://proxy.internal:8080", caCert: "/etc/ssl/corp-ca.pem" },
    );
    // On Linux, auth omits --profile when caCert is active (env or config); on macOS, caCert is stripped on browser launches so --profile stays valid.
    assert.equal(resolveAuthProfileDir("/tmp/prof", { ...env, HOME: fakeHome }, "linux"), undefined);
    assert.equal(
      resolveAuthProfileDir("/tmp/prof", { ...env, HOME: join(root, "empty-home"), AGENT_BROWSER_CA_CERT: "/etc/ca.pem" }, "linux"),
      undefined,
    );
    assert.equal(
      resolveAuthProfileDir("/tmp/prof", { ...env, HOME: join(root, "empty-home") }, "linux"),
      "/tmp/prof",
    );
    assert.equal(resolveAuthProfileDir("/tmp/prof", { ...env, HOME: fakeHome }, "darwin"), "/tmp/prof");
    // Live CLI verifies platform CA behavior: Linux rejects --profile + caCert, while non-Linux strips caCert so launch is not blocked by the Linux-only guard.
    const shortSockDir = await mkdtemp(join("/tmp", "ora-s-"));
    t.after(() => rm(shortSockDir, { recursive: true, force: true }));
    if (process.platform === "linux") {
      const rejected = await runAgentBrowser(
        ["--session", "o-ca", "--profile", join(root, "auth-prof"), "open", "about:blank"],
        { env: { ...env, HOME: fakeHome, AGENT_BROWSER_SOCKET_DIR: shortSockDir }, timeoutMs: 10_000, allowFailure: true },
      );
      assert.notEqual(rejected.code, 0);
      assert.match(rejected.stderr + rejected.stdout, /--ca-cert.*--profile|cannot use/i);
    } else {
      const launchEnv = {
        ...env,
        HOME: fakeHome,
        AGENT_BROWSER_CA_CERT: "/etc/ssl/env-ca.pem",
        AGENT_BROWSER_SOCKET_DIR: shortSockDir,
      };
      const launch = await runAgentBrowser(
        ["--session", "o-ca", "--profile", join(root, "auth-prof"), "open", "about:blank"],
        { env: launchEnv, timeoutMs: 15_000, allowFailure: true },
      );
      try {
        const combined = launch.stderr + launch.stdout;
        assert.doesNotMatch(combined, /--ca-cert|supported only on Linux/i);
        if (!/no compatible browser|chrome.*not found|no chrome/i.test(combined)) {
          assert.equal(launch.code, 0, combined);
        }
      } finally {
        await runAgentBrowser(["--session", "o-ca", "close"], {
          env: launchEnv,
          timeoutMs: 5_000,
          allowFailure: true,
        });
      }
    }
    // Live CLI still emits plain text even though user config had json:true.
    const res = await runAgentBrowser(["--session", "oracle-config-test", "session"], {
      env: { ...env, HOME: fakeHome },
    });
    assert.equal(res.stdout.trim(), "oracle-config-test");
  });
});

test("archive applies nested Git ignores and does not follow a symlink back to the archive root", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-nested-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  const nested = join(repo, "nested");
  const ignoredCheckout = join(repo, "ignored-checkout");
  await mkdir(nested, { recursive: true });
  await mkdir(ignoredCheckout);
  for (const cwd of [repo, nested, ignoredCheckout]) execFileSync("git", ["init", "-q"], { cwd });
  await writeFile(join(repo, ".gitignore"), "ignored-checkout/\n");
  await writeFile(join(ignoredCheckout, "ignored.txt"), "ignored by the outer checkout");
  await symlink("ignored-checkout/ignored.txt", join(repo, "outer-ignored.txt"));
  await writeFile(join(nested, ".gitignore"), "*.secret\n");
  await writeFile(join(nested, "fixture.secret"), "ignored file");
  await writeFile(join(nested, "index.js"), "included file");
  await symlink(".", join(repo, "loop"));
  const archive = await createContextArchive({
    cwd: repo,
    files: ["."],
    format: "tar.gz",
    maxBytes: 1024 * 1024,
    outputPath: join(root, "archive.tar.gz"),
  });
  const entries = await unpackTar(gunzipSync(await readFile(archive.archivePath)));
  const paths = entries.map(({ header }) => header.name);
  await t.test("nested ignores", () => {
    assert.ok(paths.includes("nested/index.js"));
    assert.ok(!paths.includes("nested/fixture.secret"), paths.join(", "));
  });
  await t.test("root symlink", () => {
    assert.ok(!paths.some((path) => path.startsWith("loop/")), paths.join(", "));
  });
  assert.ok(!paths.includes("outer-ignored.txt"), paths.join(", "));
  await assert.rejects(() => createContextArchive({
    cwd: repo,
    files: ["ignored-checkout"],
    format: "tar.gz",
    maxBytes: 1024 * 1024,
    outputPath: join(root, "ignored.tar.gz"),
  }), /No archivable files/);
});

test("ensureChromeInstalled checks structured chrome.installed status rather than matching CDN pass lines", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-chrome-check-"));
  const stubBin = join(root, "fake-agent-browser.sh");
  const prevBin = process.env.PI_ORACLE_AGENT_BROWSER_BIN;
  t.after(async () => {
    if (prevBin === undefined) delete process.env.PI_ORACLE_AGENT_BROWSER_BIN;
    else process.env.PI_ORACLE_AGENT_BROWSER_BIN = prevBin;
    resetAgentBrowserCommandCache();
    await rm(root, { recursive: true, force: true });
  });

  await writeFile(
    stubBin,
    `#!/bin/sh
echo '{"checks":[{"id":"chrome.installed","status":"fail","message":"No Chrome binary found"},{"id":"net.chrome_cdn","status":"pass","message":"Chrome for Testing CDN reachable"}],"success":false}'
exit 1
`,
  );
  await chmod(stubBin, 0o755);
  process.env.PI_ORACLE_AGENT_BROWSER_BIN = stubBin;
  resetAgentBrowserCommandCache();

  await assert.rejects(
    () => ensureChromeInstalled({ autoInstall: false }),
    /No local Chrome\/Chromium browser found/,
  );
});

test("runAgentBrowser closes stdin immediately and escalates SIGTERM-ignoring children to SIGKILL", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-browser-exec-"));
  const prevBin = process.env.PI_ORACLE_AGENT_BROWSER_BIN;
  t.after(async () => {
    if (prevBin === undefined) delete process.env.PI_ORACLE_AGENT_BROWSER_BIN;
    else process.env.PI_ORACLE_AGENT_BROWSER_BIN = prevBin;
    resetAgentBrowserCommandCache();
    await rm(root, { recursive: true, force: true });
  });

  // Stdin-reading binary exits immediately because stdin is closed.
  process.env.PI_ORACLE_AGENT_BROWSER_BIN = "/bin/cat";
  resetAgentBrowserCommandCache();
  const catRes = await runAgentBrowser([], { timeoutMs: 2_000 });
  assert.equal(catRes.code, 0);
  assert.equal(catRes.stdout, "");

  // Child that ignores SIGTERM is terminated via SIGKILL escalation.
  const trapScript = join(root, "trap-term.sh");
  const pidFile = join(root, "child.pid");
  await writeFile(
    trapScript,
    `#!/bin/sh
trap '' TERM
printf '%s\n' "$$" > ${JSON.stringify(pidFile)}
while :; do sleep 1; done
`,
  );
  await chmod(trapScript, 0o755);
  process.env.PI_ORACLE_AGENT_BROWSER_BIN = trapScript;
  resetAgentBrowserCommandCache();

  await assert.rejects(() => runAgentBrowser([], { timeoutMs: 800 }), /timed out/i);
  const childPid = Number((await readFile(pidFile, "utf8")).trim());
  assert.ok(childPid > 0);
  let alive = true;
  try {
    process.kill(childPid, 0);
  } catch {
    alive = false;
  }
  assert.equal(alive, false, "timed-out child trapping SIGTERM must be killed by SIGKILL escalation");
});

test("archive packs tar.zst and tar.gz, respects .gitignore, excludes secrets, and rejects escaping symlinks", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-arc-test-"));
  const repoDir = join(root, "repo");
  const outsideDir = join(root, "outside");
  const outDir = join(root, "out");
  await mkdir(join(repoDir, "src"), { recursive: true });
  await mkdir(join(repoDir, "secrets"), { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  execFileSync("git", ["init", "-q"], { cwd: repoDir });
  await writeFile(join(repoDir, ".gitignore"), "ignored-dir/\n*.log\n");
  await mkdir(join(repoDir, "ignored-dir"), { recursive: true });
  await writeFile(join(repoDir, "ignored-dir", "junk.txt"), "should not be archived");
  await writeFile(join(repoDir, "debug.log"), "ignored log");
  await writeFile(join(repoDir, "src", "app.ts"), "export const answer = 42;\n");
  await writeFile(join(repoDir, ".env"), "SECRET=123\n");
  await writeFile(join(repoDir, ".env.example"), "SECRET=\n");
  await writeFile(join(repoDir, "secrets", "token.txt"), "topsecret\n");
  await writeFile(join(repoDir, ".pypirc"), "password=secret\n");
  await writeFile(join(repoDir, ".scratchpad.md"), "private notes\n");
  await writeFile(join(repoDir, "deploy.tfstate"), "{}\n");
  await mkdir(join(repoDir, ".pi"), { recursive: true });
  await writeFile(join(repoDir, ".pi", "oracle.json"), "{}\n");
  await mkdir(join(repoDir, ".oracle-context"), { recursive: true });
  await writeFile(join(repoDir, ".oracle-context", "old.tar.zst"), "old\n");
  await mkdir(join(repoDir, ".artifacts"), { recursive: true });
  await writeFile(join(repoDir, ".artifacts", "shot.png"), "png\n");
  await mkdir(join(repoDir, ".crabbox"), { recursive: true });
  await writeFile(join(repoDir, ".crabbox", "token.json"), "{}\n");
  await mkdir(join(repoDir, ".terraform"), { recursive: true });
  await writeFile(join(repoDir, ".terraform", "terraform.tfstate"), "{}\n");

  // Nested git repo and in-root directory symlink must be expanded rather than silently dropped.
  await mkdir(join(repoDir, "vendor", "lib"), { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: join(repoDir, "vendor", "lib") });
  await writeFile(join(repoDir, "vendor", "lib", "index.js"), "export const vendored = true;\n");
  await symlink(join(repoDir, "ignored-dir"), join(repoDir, "vendor", "lib", "data"));
  await symlink(join(repoDir, "ignored-dir", "junk.txt"), join(repoDir, "vendor", "lib", "leak.txt"));
  await mkdir(join(repoDir, "shared-target"), { recursive: true });
  await writeFile(join(repoDir, "shared-target", "util.ts"), "export const u = 1;\n");
  await writeFile(join(repoDir, "shared-target", "nested.log"), "ignored inside symlinked dir\n");
  await symlink(join(repoDir, "shared-target"), join(repoDir, "linked-dir"));

  // Symlinks targeting excluded secret/state paths inside root must also be excluded.
  await symlink(join(repoDir, "secrets"), join(repoDir, "expose-secrets"));
  await symlink(join(repoDir, ".pi"), join(repoDir, "expose-pi"));
  await symlink(join(repoDir, ".env"), join(repoDir, "expose-env.txt"));

  // Symlinks targeting gitignored directories or files inside root must also be excluded.
  await symlink(join(repoDir, "ignored-dir"), join(repoDir, "public-ignored"));
  await symlink(join(repoDir, "ignored-dir", "junk.txt"), join(repoDir, "link-ignored.txt"));
  await symlink(join(repoDir, "debug.log"), join(repoDir, "link-debug.txt"));

  await writeFile(join(outsideDir, "host-secret.txt"), "escape!\n");

  assert.equal(isExcludedRelativePath(".env"), true);
  assert.equal(isExcludedRelativePath(".env.example"), false);
  assert.equal(isExcludedRelativePath("secrets/token.txt"), true);
  assert.equal(isExcludedRelativePath("src/app.ts"), false);

  // ChatGPT .tar.zst
  const zstOut = join(outDir, "context.tar.zst");
  const zstRes = await createContextArchive({
    cwd: repoDir,
    files: ["."],
    format: "tar.zst",
    maxBytes: 10 * 1024 * 1024,
    outputPath: zstOut,
  });
  assert.equal(zstRes.format, "tar.zst");
  assert.ok(zstRes.includedPaths.includes("src/app.ts"));
  assert.ok(zstRes.includedPaths.includes(".env.example"));
  assert.ok(zstRes.includedPaths.includes("vendor/lib/index.js"));
  assert.ok(zstRes.includedPaths.includes("linked-dir/util.ts"));
  assert.ok(!zstRes.includedPaths.includes(".env"));
  assert.ok(!zstRes.includedPaths.includes("secrets/token.txt"));
  assert.ok(!zstRes.includedPaths.includes(".pypirc"));
  assert.ok(!zstRes.includedPaths.includes(".scratchpad.md"));
  assert.ok(!zstRes.includedPaths.includes("deploy.tfstate"));
  assert.ok(!zstRes.includedPaths.includes(".pi/oracle.json"));
  assert.ok(!zstRes.includedPaths.includes(".oracle-context/old.tar.zst"));
  assert.ok(!zstRes.includedPaths.includes(".artifacts/shot.png"));
  assert.ok(!zstRes.includedPaths.includes(".crabbox/token.json"));
  assert.ok(!zstRes.includedPaths.includes(".terraform/terraform.tfstate"));
  assert.ok(!zstRes.includedPaths.includes("expose-secrets/token.txt"));
  assert.ok(!zstRes.includedPaths.includes("expose-pi/oracle.json"));
  assert.ok(!zstRes.includedPaths.includes("expose-env.txt"));
  assert.ok(!zstRes.includedPaths.includes("public-ignored/junk.txt"));
  assert.ok(!zstRes.includedPaths.includes("link-ignored.txt"));
  assert.ok(!zstRes.includedPaths.includes("link-debug.txt"));
  assert.ok(!zstRes.includedPaths.includes("linked-dir/nested.log"));
  assert.ok(!zstRes.includedPaths.includes("vendor/lib/data/junk.txt"));
  assert.ok(!zstRes.includedPaths.includes("vendor/lib/leak.txt"));
  assert.ok(!zstRes.includedPaths.includes("ignored-dir/junk.txt"));
  assert.ok(!zstRes.includedPaths.includes("debug.log"));

  const zstRaw = await readFile(zstOut);
  const zstEntries = await unpackTar(zstdDecompressSync(zstRaw));
  const appEntry = zstEntries.find((entry) => entry.header.name === "src/app.ts");
  assert.ok(appEntry?.data);
  assert.equal(new TextDecoder().decode(appEntry.data), "export const answer = 42;\n");

  // Explicitly targeting a nested git repository also succeeds cleanly.
  const nestedRes = await createContextArchive({
    cwd: repoDir,
    files: ["vendor/lib"],
    format: "tar.gz",
    maxBytes: 10 * 1024 * 1024,
    outputPath: join(outDir, "nested.tar.gz"),
  });
  assert.deepEqual(nestedRes.includedPaths, ["vendor/lib/index.js"]);

  // Grok .tar.gz
  const gzOut = join(outDir, "context.tar.gz");
  const gzRes = await createContextArchive({
    cwd: repoDir,
    files: ["src/app.ts"],
    format: "tar.gz",
    maxBytes: 10 * 1024 * 1024,
    outputPath: gzOut,
  });
  assert.equal(gzRes.fileCount, 1);
  const gzEntries = await unpackTar(gunzipSync(await readFile(gzOut)));
  assert.equal(gzEntries.length, 1);
  assert.equal(gzEntries[0]?.header.name, "src/app.ts");

  // Size ceiling error reports topDirectories and deletes oversized output.
  await writeFile(join(repoDir, "src", "big.bin"), Buffer.alloc(64 * 1024, 0x5a));
  await assert.rejects(
    () => createContextArchive({
      cwd: repoDir,
      files: ["."],
      format: "tar.gz",
      maxBytes: 32,
      outputPath: join(outDir, "too-big.tar.gz"),
    }),
    (error: unknown) => {
      assert.ok(error instanceof OracleArchiveTooLargeError);
      assert.equal(error.code, "archive_too_large");
      assert.ok(error.topDirectories.some((entry) => entry.path === "src"));
      return true;
    },
  );

  // Symlink escaping root must be rejected.
  await symlink(join(outsideDir, "host-secret.txt"), join(repoDir, "escape-link.txt"));
  await assert.rejects(
    () => createContextArchive({
      cwd: repoDir,
      files: ["."],
      format: "tar.gz",
      maxBytes: 10 * 1024 * 1024,
      outputPath: join(outDir, "escape.tar.gz"),
    }),
    /escapes project root/i,
  );
});

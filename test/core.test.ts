import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import { statSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { createServer } from "node:net";
import { syncBuiltinESMExports } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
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
  scrubBrowserSubprocessEnv,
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

test("the README documents the package's supported Node engine range", async () => {
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  const readme = await readFile(new URL("../README.md", import.meta.url), "utf8");
  assert.equal(/^-\s+Node\.js `([^`]+)`$/m.exec(readme)?.[1], pkg.engines.node);
});

test("Windows env scrubbing ignores case and preserves the trusted config path", () => {
  const env = {
    agent_browser_json: "1",
    Agent_Browser_Session: "hijack",
    agent_browser_ca_cert: "ca.pem",
    sweet_cookie_chrome_safe_storage_password: "secret",
    agent_browser_config: "trusted.json",
    Path: "trusted-path",
  };
  assert.deepEqual(scrubBrowserSubprocessEnv(env, "win32"), {
    AGENT_BROWSER_CA_CERT: "ca.pem",
    AGENT_BROWSER_CONFIG: "trusted.json",
    PATH: "trusted-path",
  });
  assert.deepEqual(scrubBrowserSubprocessEnv(env, "linux"), env);

  const launched = agentBrowserEnv(env, { platform: "win32", stripCaCert: true });
  assert.equal(launched.AGENT_BROWSER_CA_CERT, undefined);
  assert.equal(launched.PATH, "trusted-path");
});

test("agent-browser sees equivalent Windows settings from clean and mixed trusted config", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "obr-"));
  const calls: Array<Record<string, unknown>> = [];
  const spawn = t.mock.method(childProcess, "execFile");
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const launches = () => spawn.mock.calls.flatMap(({ arguments: [, argv, options] }) =>
    Array.isArray(argv) && argv.includes("open")
      ? [{ argv, config: options?.env?.AGENT_BROWSER_CONFIG }]
      : []);
  // The real CLI parses both configurations and sends its effective settings to this
  // local daemon fixture. No Chrome or network navigation is needed.
  const daemon = createServer((socket) => {
    createInterface({ input: socket }).once("line", (line) => {
      const { id, ...command } = JSON.parse(line);
      calls.push(command);
      const config = launches().at(-1)?.config;
      if (config && config !== configPath && process.platform !== "win32") {
        assert.equal(statSync(config).mode & 0o777, 0o600);
        assert.equal(statSync(dirname(config)).mode & 0o777, 0o700);
      }
      socket.end(JSON.stringify({ id, success: true, data: { title: "Fixture", url: command.url } }) + "\n");
    });
  });
  t.after(async () => {
    if (daemon.listening) await new Promise<void>((close) => daemon.close(() => close()));
    await rm(root, { recursive: true, force: true });
  });
  if (process.platform === "win32") {
    daemon.listen(0, "127.0.0.1");
  } else {
    daemon.listen(join(root, "oracle.sock"));
  }
  await once(daemon, "listening");
  const address = daemon.address();
  if (address && typeof address === "object") await writeFile(join(root, "oracle.port"), String(address.port));
  await writeFile(join(root, "oracle.version"), "0.45.0");
  await writeFile(join(root, "oracle.config"), '{"debug":false}');

  const dataDir = join(root, "oracle-data");
  await mkdir(dataDir);
  const configPath = join(root, "config.json");
  const headers = { Authorization: "Bearer fixture", Cookie: "session=fixture-secret" };
  const extensions = ["C:\\a,b\\extension", "C:\\c,d\\extension"];
  const initScripts = ["C:\\a,b\\init.js", "C:\\c,d\\init.js"];
  const trusted = {
    proxy: "http://proxy.example:8080",
    executablePath: "C:\\Program Files\\Chrome\\chrome.exe",
    headers: JSON.stringify(headers),
    extensions,
    initScripts,
    capture: ["flow"],
    idleTimeout: "30m",
    ignoreHttpsErrors: true,
    defaultTimeout: 1234, // Env-only; must remain ignored in both files.
    inputMode: "smooth", // CLI-only.
  };
  const env = {
    ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {}),
    HOME: root,
    PI_ORACLE_DATA_DIR: dataDir,
    agent_browser_config: configPath,
    AGENT_BROWSER_SOCKET_DIR: root,
    agent_browser_ignore_https_errors: "false",
    AGENT_BROWSER_IDLE_TIMEOUT_MS: "bogus",
    agent_browser_json: "1",
    Agent_Browser_Session: "hijack",
  };
  const options = { platform: "win32", env, timeoutMs: 5000 } as const;
  const args = ["--session", "oracle", "open", "https://example.com/"];
  await writeFile(configPath, JSON.stringify(trusted));
  assert.equal(agentBrowserEnv(env, options).AGENT_BROWSER_CONFIG, configPath);
  const direct = await runAgentBrowser(args, options);

  await writeFile(configPath, JSON.stringify({ ...trusted, json: true }));
  const projected = agentBrowserEnv(env, options);
  assert.equal(projected.AGENT_BROWSER_CONFIG, agentBrowserEnv({ HOME: dataDir }).AGENT_BROWSER_CONFIG);
  assert.equal(projected.AGENT_BROWSER_JSON, undefined);
  assert.equal(projected.AGENT_BROWSER_SESSION, undefined);
  assert.equal(projected.AGENT_BROWSER_DEFAULT_TIMEOUT, undefined);
  assert.equal(projected.AGENT_BROWSER_IDLE_TIMEOUT_MS, trusted.idleTimeout);
  const withValidTimeout = agentBrowserEnv({ ...env, AGENT_BROWSER_IDLE_TIMEOUT_MS: "\u00852s" }, options);
  assert.equal(withValidTimeout.AGENT_BROWSER_IDLE_TIMEOUT_MS, "\u00852s");
  const mixed = await runAgentBrowser(args, options);

  // Oracle also accepts an object when projecting headers from a mixed config.
  await writeFile(configPath, JSON.stringify({ ...trusted, headers, json: true }));
  await runAgentBrowser(args, options);

  assert.match(direct.stdout, /Fixture/);
  assert.equal(mixed.stdout, direct.stdout);
  assert.equal(calls.length, 3);
  const expected = calls[0]!;
  assert.deepEqual(expected.headers, headers);
  const settings = expected.settings as Record<string, unknown>;
  assert.deepEqual(settings.capture, ["flow"]);
  assert.equal(settings.proxy, trusted.proxy);
  assert.equal(settings["executable-path"], trusted.executablePath);
  assert.equal(settings["idle-timeout"], "1800000");
  assert.equal(settings["ignore-https-errors"], true);
  assert.deepEqual(settings.extensions, extensions);
  assert.deepEqual(settings["init-scripts"], initScripts);
  assert.deepEqual(calls, [expected, expected, expected]);
  const [cleanLaunch, ...projectedLaunches] = launches();
  assert.equal(cleanLaunch?.config, configPath);
  assert.equal(projectedLaunches.length, 2);
  for (const { argv, config } of projectedLaunches) {
    assert.ok(!argv.includes("--headers"));
    assert.ok(argv.every((arg) => Object.values(headers).every((secret) => !arg.includes(secret))));
    assert.deepEqual(argv.filter((_, i) => argv[i - 1] === "--extension"), extensions);
    assert.deepEqual(argv.filter((_, i) => argv[i - 1] === "--init-script"), initScripts);
    assert.ok(config && config !== configPath);
    await assert.rejects(readFile(config), { code: "ENOENT" });
  }
  assert.deepEqual(await readdir(dataDir), []);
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

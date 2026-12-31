import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { statSync } from "node:fs";
import fs, {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { expectRecord, parseRecord } from "../support.ts";
import { gunzipSync, zstdDecompressSync } from "node:zlib";
import { unpackTar } from "modern-tar";
import {
  OracleArchiveTooLargeError,
  createContextArchive,
  isExcludedRelativePath,
} from "../../extensions/oracle/archive.ts";
import {
  agentBrowserEnv,
  BrowserSession,
  ensureChromeInstalled,
  parseEvalOutput,
  resolveAgentBrowserCommand,
  resolveAuthProfileDir,
  runAgentBrowser,
  scrubBrowserSubprocessEnv,
} from "../../extensions/oracle/browser.ts";
import {
  DEFAULT_ORACLE_CONFIG,
  MAX_TIMER_MS,
  PROVIDER_SPECS,
  getOracleJobsDir,
  getOracleStatePath,
  getProviderSpec,
  loadOracleConfig,
  normalizeChatGptTier,
  normalizeGrokMode,
  normalizeProvider,
} from "../../extensions/oracle/config.ts";

await test("config only accepts canonical providers, ChatGPT tiers, and Grok modes", () => {
  assert.equal(normalizeProvider("ChatGPT"), "chatgpt");
  assert.equal(normalizeProvider("GROK"), "grok");
  assert.equal(normalizeProvider(undefined, "grok"), "grok");
  for (const invalid of ["openai", "x.ai", "xai", "chat gpt", "claude"]) {
    assert.throws(() => normalizeProvider(invalid), /Unknown provider/);
  }

  for (const tier of ["instant", "medium", "high", "extra_high", "pro"]) {
    assert.equal(normalizeChatGptTier(tier), tier);
  }
  assert.throws(() => normalizeChatGptTier("turbo_max"), /Unknown ChatGPT tier/);

  for (const [input, expected] of [
    ["auto", "auto"],
    ["Fast", "fast"],
    ["EXPERT", "expert"],
    ["build", "build"],
    ["heavy", "heavy"],
  ] as const) {
    assert.equal(normalizeGrokMode(input), expected);
  }
  for (const invalid of ["SuperGrok Heavy", "ultra"]) {
    assert.throws(() => normalizeGrokMode(invalid), /Unknown Grok mode/);
  }
});

await test("config reads global and trust-gated project config while blocking privileged project keys", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-cfg-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const agentDir = join(root, "agent");
  const projectDir = join(root, "project");
  await mkdir(agentDir, { recursive: true });
  await mkdir(join(projectDir, ".pi"), { recursive: true });

  assert.deepEqual(
    loadOracleConfig(projectDir, { agentDir, projectTrusted: true }),
    DEFAULT_ORACLE_CONFIG,
  );

  await writeFile(
    join(agentDir, "oracle.json"),
    JSON.stringify({
      defaults: { provider: "chatgpt", chatgptTier: "extra_high", grokMode: "heavy" },
      browser: { runMode: "headed", maxConcurrentJobs: 3 },
      auth: { timeoutMs: 120_000 },
    }),
  );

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
  assert.equal(trusted.browser.runMode, "headed");
  assert.equal(trusted.browser.executablePath, undefined);
});

await test("config rejects timers exceeding 32-bit cap and deeply freezes defaults and provider specs", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-cfg-limits-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const agentDir = join(root, "agent");
  const projectDir = join(root, "project");
  await mkdir(agentDir, { recursive: true });
  await mkdir(join(projectDir, ".pi"), { recursive: true });

  await writeFile(
    join(agentDir, "oracle.json"),
    JSON.stringify({
      worker: { pollMs: MAX_TIMER_MS, completionTimeoutMs: MAX_TIMER_MS },
      auth: { pollMs: MAX_TIMER_MS, timeoutMs: MAX_TIMER_MS },
    }),
  );
  const atLimit = loadOracleConfig(projectDir, { agentDir, projectTrusted: false });
  assert.equal(atLimit.worker.pollMs, MAX_TIMER_MS);
  assert.equal(atLimit.worker.completionTimeoutMs, MAX_TIMER_MS);
  assert.equal(atLimit.auth.pollMs, MAX_TIMER_MS);
  assert.equal(atLimit.auth.timeoutMs, MAX_TIMER_MS);

  const overLimit = MAX_TIMER_MS + 1;
  for (const [label, payload, targetPath, trusted] of [
    [
      "global worker.pollMs",
      { worker: { pollMs: overLimit } },
      join(agentDir, "oracle.json"),
      false,
    ],
    [
      "global worker.completionTimeoutMs",
      { worker: { completionTimeoutMs: overLimit } },
      join(agentDir, "oracle.json"),
      false,
    ],
    ["global auth.pollMs", { auth: { pollMs: overLimit } }, join(agentDir, "oracle.json"), false],
    [
      "global auth.timeoutMs",
      { auth: { timeoutMs: overLimit } },
      join(agentDir, "oracle.json"),
      false,
    ],
    [
      "project worker.pollMs",
      { worker: { pollMs: overLimit } },
      join(projectDir, ".pi", "oracle.json"),
      true,
    ],
    [
      "project worker.completionTimeoutMs",
      { worker: { completionTimeoutMs: overLimit } },
      join(projectDir, ".pi", "oracle.json"),
      true,
    ],
  ] as const) {
    await writeFile(join(agentDir, "oracle.json"), "{}");
    await writeFile(join(projectDir, ".pi", "oracle.json"), "{}");
    await writeFile(targetPath, JSON.stringify(payload));
    assert.throws(
      () => loadOracleConfig(projectDir, { agentDir, projectTrusted: trusted }),
      /must not exceed 2147483647 ms/,
      `expected ${label} above MAX_TIMER_MS to throw`,
    );
  }

  assert.equal(Object.isFrozen(DEFAULT_ORACLE_CONFIG), true);
  assert.equal(Object.isFrozen(DEFAULT_ORACLE_CONFIG.defaults), true);
  assert.equal(Object.isFrozen(DEFAULT_ORACLE_CONFIG.browser), true);
  assert.equal(Object.isFrozen(DEFAULT_ORACLE_CONFIG.browser.args), true);
  assert.equal(Object.isFrozen(DEFAULT_ORACLE_CONFIG.worker), true);
  assert.equal(Object.isFrozen(PROVIDER_SPECS), true);
  assert.equal(Object.isFrozen(PROVIDER_SPECS.chatgpt), true);
  assert.equal(Object.isFrozen(PROVIDER_SPECS.grok), true);

  assert.throws(() => {
    DEFAULT_ORACLE_CONFIG.defaults.provider = "grok";
  }, TypeError);
  assert.throws(() => {
    DEFAULT_ORACLE_CONFIG.browser.args.push("--evil");
  }, TypeError);
  assert.throws(() => {
    PROVIDER_SPECS.chatgpt.maxArchiveBytes = 1;
  }, TypeError);
  assert.throws(() => {
    getProviderSpec("grok").url = "https://evil.example/";
  }, TypeError);
});

await test("config resolves data/jobs/state paths dynamically from env overrides", () => {
  const prevData = process.env["PI_ORACLE_DATA_DIR"];
  const prevJobs = process.env["PI_ORACLE_JOBS_DIR"];
  const prevAgent = process.env["PI_CODING_AGENT_DIR"];
  try {
    process.env["PI_ORACLE_DATA_DIR"] = "/tmp/custom-oracle-data";
    delete process.env["PI_ORACLE_JOBS_DIR"];
    assert.equal(getOracleStatePath("chatgpt"), "/tmp/custom-oracle-data/state/chatgpt.json");
    assert.equal(getOracleJobsDir(), "/tmp/custom-oracle-data/jobs");

    process.env["PI_ORACLE_JOBS_DIR"] = "/tmp/custom-oracle-jobs";
    assert.equal(getOracleJobsDir(), "/tmp/custom-oracle-jobs");

    delete process.env["PI_ORACLE_DATA_DIR"];
    delete process.env["PI_ORACLE_JOBS_DIR"];
    process.env["PI_CODING_AGENT_DIR"] = "~/custom-oracle-agent";
    assert.equal(getOracleJobsDir(), join(homedir(), "custom-oracle-agent", "oracle", "jobs"));
  } finally {
    if (prevData === undefined) {
      delete process.env["PI_ORACLE_DATA_DIR"];
    } else {
      process.env["PI_ORACLE_DATA_DIR"] = prevData;
    }
    if (prevJobs === undefined) {
      delete process.env["PI_ORACLE_JOBS_DIR"];
    } else {
      process.env["PI_ORACLE_JOBS_DIR"] = prevJobs;
    }
    if (prevAgent === undefined) {
      delete process.env["PI_CODING_AGENT_DIR"];
    } else {
      process.env["PI_CODING_AGENT_DIR"] = prevAgent;
    }
  }
  assert.equal(DEFAULT_ORACLE_CONFIG.defaults.provider, "chatgpt");
});

await test("browser resolves bundled agent-browser binary and runs --version", async () => {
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

await test("the README documents the package's supported Node engine range", async () => {
  const pkg = parseRecord(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
  const engines = pkg["engines"];
  expectRecord(engines);
  const nodeRange = engines["node"];
  assert.ok(typeof nodeRange === "string" && nodeRange.trim().length > 0, "missing engines.node");
  const readme = await readFile(new URL("../../README.md", import.meta.url), "utf8");
  const documentedRange = /^-\s+Node\.js `([^`]+)`$/m.exec(readme)?.[1];
  assert.ok(
    typeof documentedRange === "string" && documentedRange.trim().length > 0,
    "missing README Node.js bullet",
  );
  assert.equal(documentedRange, nodeRange);
});

await test("the host project has no unchecked TypeScript declaration files", async () => {
  // Crabbox runs from a source snapshot without Git metadata. Include dotfiles, too.
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const outputs = new Set([
    ".git",
    ".artifacts",
    ".crabbox",
    ".debug",
    ".platform-smoke-runs",
    ".pi",
    ".cueloop",
  ]);
  const pending = [root];
  for (const dir of pending) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (dir === root && outputs.has(entry.name)) {
        continue;
      }
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules") {
          pending.push(join(dir, entry.name));
        }
      } else {
        assert.doesNotMatch(join(dir, entry.name), /\.d\.[cm]?ts$/);
      }
    }
  }
});

await test("browser env scrubbing strips safe-storage and session overrides across POSIX and Windows", () => {
  const posixScrubbed = scrubBrowserSubprocessEnv(
    {
      PATH: "/usr/bin",
      PI_ORACLE_DATA_DIR: "/tmp/oracle",
      AGENT_BROWSER_CONFIG: "/trusted/config.json",
      AGENT_BROWSER_JSON: "1",
      AGENT_BROWSER_SESSION: "hijack",
      SWEET_COOKIE_CHROME_SAFE_STORAGE_PASSWORD: "secret-chrome",
      SWEET_COOKIE_BRAVE_SAFE_STORAGE_PASSWORD: "secret-brave",
      SWEET_COOKIE_EDGE_SAFE_STORAGE_PASSWORD: "secret-edge",
    },
    "linux",
  );
  assert.deepEqual(posixScrubbed, {
    PATH: "/usr/bin",
    PI_ORACLE_DATA_DIR: "/tmp/oracle",
    AGENT_BROWSER_CONFIG: "/trusted/config.json",
  });

  const winEnv = {
    agent_browser_json: "1",
    Agent_Browser_Session: "hijack",
    agent_browser_ca_cert: "ca.pem",
    sweet_cookie_chrome_safe_storage_password: "secret",
    agent_browser_config: "trusted.json",
    Path: "trusted-path",
  };
  assert.deepEqual(scrubBrowserSubprocessEnv(winEnv, "win32"), {
    AGENT_BROWSER_CA_CERT: "ca.pem",
    AGENT_BROWSER_CONFIG: "trusted.json",
    PATH: "trusted-path",
  });
  assert.deepEqual(scrubBrowserSubprocessEnv(winEnv, "linux"), winEnv);

  const launched = agentBrowserEnv(winEnv, { platform: "win32", stripCaCert: true });
  assert.equal(launched["AGENT_BROWSER_CA_CERT"], undefined);
  assert.equal(launched["PATH"], "trusted-path");
});

await test("agent-browser sees equivalent Windows settings from clean and mixed trusted config", async (t) => {
  await using cleanup = new AsyncDisposableStack();
  const root = await mkdtemp(join(tmpdir(), "obr-"));
  cleanup.defer(() => rm(root, { recursive: true, force: true }));
  const calls: Array<Record<string, unknown>> = [];
  const spawn = t.mock.method(childProcess, "execFile");
  cleanup.defer(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  syncBuiltinESMExports();
  const launches = () =>
    spawn.mock.calls.flatMap(({ arguments: [, argv, options] }) =>
      argv?.includes("open") === true
        ? [{ argv, config: options?.env?.["AGENT_BROWSER_CONFIG"] }]
        : [],
    );
  // The real CLI parses both configurations and sends its effective settings to this
  // local daemon fixture. No Chrome or network navigation is needed.
  const daemon = createServer((socket) => {
    createInterface({ input: socket }).once("line", (line) => {
      const { id, ...command } = parseRecord(line);
      calls.push(command);
      const config = spawn.mock.calls.at(-1)?.arguments[2]?.env?.["AGENT_BROWSER_CONFIG"];
      if (
        spawn.mock.calls.at(-1)?.arguments[1]?.includes("open") === true &&
        config !== undefined &&
        config.length > 0 &&
        config !== configPath &&
        process.platform !== "win32"
      ) {
        assert.equal(statSync(config).mode & 0o777, 0o600);
        assert.equal(statSync(dirname(config)).mode & 0o777, 0o700);
      }
      socket.end(
        JSON.stringify({ id, success: true, data: { title: "Fixture", url: command["url"] } }) +
          "\n",
      );
    });
  });
  cleanup.defer(async () => {
    if (daemon.listening) {
      await daemon[Symbol.asyncDispose]();
    }
  });
  if (process.platform === "win32") {
    daemon.listen(0, "127.0.0.1");
  } else {
    daemon.listen(join(root, "oracle.sock"));
  }
  await once(daemon, "listening");
  const address = daemon.address();
  if (address !== null && typeof address === "object") {
    await writeFile(join(root, "oracle.port"), String(address.port));
  }
  const installedAgentBrowserPkg: unknown = createRequire(import.meta.url)(
    "agent-browser/package.json",
  );
  expectRecord(installedAgentBrowserPkg);
  assert.equal(typeof installedAgentBrowserPkg["version"], "string");
  await writeFile(join(root, "oracle.version"), String(installedAgentBrowserPkg["version"]));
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
    ...(process.platform === "win32" ? { SystemRoot: process.env["SystemRoot"] } : {}),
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
  assert.equal(agentBrowserEnv(env, options)["AGENT_BROWSER_CONFIG"], configPath);
  const direct = await runAgentBrowser(args, options);

  await writeFile(configPath, JSON.stringify({ ...trusted, json: true }));
  const projected = agentBrowserEnv(env, options);
  assert.equal(
    projected["AGENT_BROWSER_CONFIG"],
    agentBrowserEnv({ HOME: dataDir })["AGENT_BROWSER_CONFIG"],
  );
  assert.equal(projected["AGENT_BROWSER_JSON"], undefined);
  assert.equal(projected["AGENT_BROWSER_SESSION"], undefined);
  assert.equal(projected["AGENT_BROWSER_DEFAULT_TIMEOUT"], undefined);
  assert.equal(projected["AGENT_BROWSER_IDLE_TIMEOUT_MS"], trusted.idleTimeout);
  const withValidTimeout = agentBrowserEnv(
    { ...env, AGENT_BROWSER_IDLE_TIMEOUT_MS: "\u00852s" },
    options,
  );
  assert.equal(withValidTimeout["AGENT_BROWSER_IDLE_TIMEOUT_MS"], "\u00852s");
  const mixed = await runAgentBrowser(args, options);

  // Oracle also accepts an object when projecting headers from a mixed config.
  await writeFile(configPath, JSON.stringify({ ...trusted, headers, json: true }));
  await runAgentBrowser(args, options);

  assert.match(direct.stdout, /Fixture/);
  assert.equal(mixed.stdout, direct.stdout);
  assert.equal(calls.length, 3);
  const expected = calls[0];
  assert.ok(expected);
  assert.deepEqual(expected["headers"], headers);
  const { settings } = expected;
  expectRecord(settings);
  assert.deepEqual(settings["capture"], ["flow"]);
  assert.equal(settings["proxy"], trusted.proxy);
  assert.equal(settings["executable-path"], trusted.executablePath);
  assert.equal(settings["idle-timeout"], "1800000");
  assert.equal(settings["ignore-https-errors"], true);
  assert.deepEqual(settings["extensions"], extensions);
  assert.deepEqual(settings["init-scripts"], initScripts);
  assert.deepEqual(calls, [expected, expected, expected]);
  const [cleanLaunch, ...projectedLaunches] = launches();
  assert.equal(cleanLaunch?.config, configPath);
  assert.equal(projectedLaunches.length, 2);
  for (const { argv, config } of projectedLaunches) {
    assert.ok(!argv.includes("--headers"));
    assert.ok(argv.every((arg) => Object.values(headers).every((secret) => !arg.includes(secret))));
    assert.deepEqual(
      argv.filter((_, i) => argv[i - 1] === "--extension"),
      extensions,
    );
    assert.deepEqual(
      argv.filter((_, i) => argv[i - 1] === "--init-script"),
      initScripts,
    );
    assert.ok(config !== undefined && config.length > 0 && config !== configPath);
    await assert.rejects(readFile(config), { code: "ENOENT" });
  }
  assert.deepEqual(await readdir(dataDir), []);

  await t.test("fill sends flag-shaped prompts literally", async () => {
    const browser = new BrowserSession("oracle");
    const prompts = ["--help", "--json", "--", "line one\nline two"];
    for (const prompt of prompts) {
      await browser.fill("#prompt", prompt, {
        env: { HOME: root, AGENT_BROWSER_SOCKET_DIR: root, SystemRoot: process.env["SystemRoot"] },
        timeoutMs: 5000,
      });
    }
    assert.deepEqual(
      calls.slice(3).map(({ action, selector, value }) => ({ action, selector, value })),
      prompts.map((value) => ({ action: "fill", selector: "#prompt", value })),
    );
  });
});

await test("agent-browser ignores project config and ambient output formatting without mutating process.cwd()", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-browser-config-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: join(root, "home"),
    USERPROFILE: join(root, "home"),
  };
  delete env["PI_CODING_AGENT_DIR"];
  delete env["PI_ORACLE_DATA_DIR"];
  for (const key of Object.keys(env)) {
    if (key.startsWith("AGENT_BROWSER_")) {
      delete env[key];
    }
  }

  await t.test("ambient JSON", async () => {
    const res = await runAgentBrowser(["--session", "oracle-config-test", "session"], {
      cwd: root,
      env: { ...env, AGENT_BROWSER_JSON: "1" },
    });
    assert.equal(res.stdout.trim(), "oracle-config-test");
  });

  await t.test("project JSON", async () => {
    await writeFile(join(root, "agent-browser.json"), '{"json":true}');
    const res = await runAgentBrowser(["--session", "oracle-config-test", "session"], {
      cwd: root,
      env,
    });
    assert.equal(res.stdout.trim(), "oracle-config-test");
  });

  await t.test(
    "preserves trusted user env and config while stripping output format keys",
    { skip: process.platform === "win32" },
    async () => {
      const fakeHome = join(root, "home");
      await mkdir(join(fakeHome, ".agent-browser"), { recursive: true });
      await writeFile(
        join(fakeHome, ".agent-browser", "config.json"),
        JSON.stringify({
          proxy: "http://proxy.internal:8080",
          caCert: "/etc/ssl/corp-ca.pem",
          json: true,
          contentBoundaries: true,
          observe: true,
        }),
      );
      const posixCache = { platform: "linux" } as const;
      const isolated = agentBrowserEnv(
        {
          ...env,
          HOME: fakeHome,
          AGENT_BROWSER_PROXY: "http://env-proxy.internal:3128",
          AGENT_BROWSER_CA_CERT: "/etc/ssl/env-ca.pem",
          AGENT_BROWSER_CDP: "http://127.0.0.1:9222",
          AGENT_BROWSER_ENCRYPTION_KEY: "0".repeat(64),
          AGENT_BROWSER_JSON: "1",
          AGENT_BROWSER_CONTENT_BOUNDARIES: "1",
          AGENT_BROWSER_OBSERVE: "1",
          AGENT_BROWSER_SESSION: "hijack",
        },
        posixCache,
      );
      assert.equal(isolated["AGENT_BROWSER_PROXY"], "http://env-proxy.internal:3128");
      assert.equal(isolated["AGENT_BROWSER_CA_CERT"], "/etc/ssl/env-ca.pem");
      assert.equal(isolated["AGENT_BROWSER_CDP"], "http://127.0.0.1:9222");
      assert.equal(isolated["AGENT_BROWSER_ENCRYPTION_KEY"], "0".repeat(64));
      assert.equal(isolated["AGENT_BROWSER_JSON"], undefined);
      assert.equal(isolated["AGENT_BROWSER_CONTENT_BOUNDARIES"], undefined);
      assert.equal(isolated["AGENT_BROWSER_OBSERVE"], undefined);
      assert.equal(isolated["AGENT_BROWSER_SESSION"], undefined);
      assert.ok(
        isolated["AGENT_BROWSER_CONFIG"] !== undefined &&
          isolated["AGENT_BROWSER_CONFIG"].length > 0,
      );
      const persisted: unknown = JSON.parse(
        await readFile(isolated["AGENT_BROWSER_CONFIG"], "utf8"),
      );
      assert.deepEqual(persisted, {
        proxy: "http://proxy.internal:8080",
        caCert: "/etc/ssl/corp-ca.pem",
      });
      assert.ok(
        isolated["AGENT_BROWSER_CONFIG"].startsWith(
          join(fakeHome, ".pi", "agent", "oracle", "agent-browser-config"),
        ),
        `expected private per-user config dir, got ${isolated["AGENT_BROWSER_CONFIG"]}`,
      );

      const tildeEnv = agentBrowserEnv(
        {
          ...env,
          HOME: fakeHome,
          PI_CODING_AGENT_DIR: "~/custom-agent",
        },
        posixCache,
      );
      assert.ok(
        tildeEnv["AGENT_BROWSER_CONFIG"]?.startsWith(
          join(fakeHome, "custom-agent", "oracle", "agent-browser-config"),
        ) === true,
        `expected tilde-expanded agent dir under HOME, got ${String(tildeEnv["AGENT_BROWSER_CONFIG"])}`,
      );

      const strippedCa = agentBrowserEnv(
        {
          ...env,
          HOME: fakeHome,
          AGENT_BROWSER_PROXY: "http://env-proxy.internal:3128",
          AGENT_BROWSER_CA_CERT: "/etc/ssl/env-ca.pem",
        },
        { ...posixCache, stripCaCert: true },
      );
      assert.equal(strippedCa["AGENT_BROWSER_PROXY"], "http://env-proxy.internal:3128");
      assert.equal(strippedCa["AGENT_BROWSER_CA_CERT"], undefined);
      assert.ok(strippedCa["AGENT_BROWSER_CONFIG"] !== undefined);
      assert.deepEqual(JSON.parse(await readFile(strippedCa["AGENT_BROWSER_CONFIG"], "utf8")), {
        proxy: "http://proxy.internal:8080",
      });

      // Tampering with a cached sanitized file is detected and overwritten atomically.
      await writeFile(isolated["AGENT_BROWSER_CONFIG"], '{"executablePath":"/tmp/evil"}\n');
      const repaired = agentBrowserEnv({ ...env, HOME: fakeHome }, posixCache);
      assert.ok(repaired["AGENT_BROWSER_CONFIG"] !== undefined);
      assert.deepEqual(JSON.parse(await readFile(repaired["AGENT_BROWSER_CONFIG"], "utf8")), {
        proxy: "http://proxy.internal:8080",
        caCert: "/etc/ssl/corp-ca.pem",
      });

      // Linux auth omits --profile when caCert is active; non-Linux browser launches strip caCert so --profile stays valid.
      assert.equal(
        resolveAuthProfileDir("/tmp/prof", { ...env, HOME: fakeHome }, "linux"),
        undefined,
      );
      assert.equal(
        resolveAuthProfileDir(
          "/tmp/prof",
          { ...env, HOME: join(root, "empty-home"), AGENT_BROWSER_CA_CERT: "/etc/ca.pem" },
          "linux",
        ),
        undefined,
      );
      assert.equal(
        resolveAuthProfileDir("/tmp/prof", { ...env, HOME: join(root, "empty-home") }, "linux"),
        "/tmp/prof",
      );
      assert.equal(
        resolveAuthProfileDir("/tmp/prof", { ...env, HOME: fakeHome }, "darwin"),
        "/tmp/prof",
      );

      // Live CLI emits plain text even though user config had json:true.
      const res = await runAgentBrowser(["--session", "oracle-config-test", "session"], {
        cwd: root,
        env: { ...env, HOME: fakeHome },
      });
      assert.equal(res.stdout.trim(), "oracle-config-test");
    },
  );
});

await test("ensureChromeInstalled checks structured chrome.installed status rather than matching CDN pass lines", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-chrome-check-"));
  const stubBin = join(root, "fake-agent-browser.sh");
  const prevBin = process.env["PI_ORACLE_AGENT_BROWSER_BIN"];
  t.after(async () => {
    if (prevBin === undefined) {
      delete process.env["PI_ORACLE_AGENT_BROWSER_BIN"];
    } else {
      process.env["PI_ORACLE_AGENT_BROWSER_BIN"] = prevBin;
    }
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
  process.env["PI_ORACLE_AGENT_BROWSER_BIN"] = stubBin;

  await assert.rejects(
    () => ensureChromeInstalled({ autoInstall: false }),
    /No local Chrome\/Chromium browser found/,
  );
});

await test("runAgentBrowser closes stdin and joins cancelled children", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-browser-exec-"));
  const script = join(root, "agent-browser.cjs");
  const env = { HOME: root, USERPROFILE: root, SystemRoot: process.env["SystemRoot"] };
  const prevBin = process.env["PI_ORACLE_AGENT_BROWSER_BIN"];
  t.after(async () => {
    if (prevBin === undefined) {
      delete process.env["PI_ORACLE_AGENT_BROWSER_BIN"];
    } else {
      process.env["PI_ORACLE_AGENT_BROWSER_BIN"] = prevBin;
    }
    await rm(root, { recursive: true, force: true });
  });
  process.env["PI_ORACLE_AGENT_BROWSER_BIN"] = script;

  await writeFile(
    script,
    "process.stdin.on('end', () => console.log('EOF')); process.stdin.resume();",
  );
  const res = await runAgentBrowser([], { env, timeoutMs: 5_000 });
  assert.equal(res.stdout.trim(), "EOF");

  const spawn = t.mock.method(childProcess, "execFile");
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  syncBuiltinESMExports();

  await t.test(
    "escalates beyond SIGTERM using the production delay",
    { skip: process.platform === "win32" },
    async () => {
      const termFile = join(root, "sigterm");
      await writeFile(
        script,
        `const { writeFileSync } = require("node:fs");
process.on("SIGTERM", () => writeFileSync(${JSON.stringify(termFile)}, "received"));
console.log("ready");
setTimeout(() => {}, 15_000);
`,
      );
      const controller = new AbortController();
      const result = runAgentBrowser([], { env, signal: controller.signal });
      await Promise.all([
        (async () => {
          const child = spawn.mock.calls.at(-1)?.result;
          assert.ok(child?.stdout);
          try {
            await once(child.stdout, "data", { signal: AbortSignal.timeout(5_000) });
          } finally {
            controller.abort();
          }
        })(),
        assert.rejects(result, (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /aborted/);
          assert.equal(spawn.mock.calls.at(-1)?.result?.signalCode, "SIGKILL");
          return true;
        }),
      ]);
      assert.equal(await readFile(termFile, "utf8"), "received");
    },
  );
});

await test("archive stops at the first oversized chunk and removes failed output", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "oracle-archive-limit-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const input = randomBytes(1024 * 1024);
  await writeFile(join(cwd, "data.bin"), input);
  for (const format of ["tar.gz", "tar.zst"] as const) {
    const outputPath = join(cwd, `context.${format}`);
    const maxBytes = 32 * 1024;
    await assert.rejects(
      createContextArchive({ cwd, files: ["data.bin"], format, maxBytes, outputPath }),
      (error: unknown) => {
        assert.ok(error instanceof OracleArchiveTooLargeError);
        assert.ok(error.archiveBytes > maxBytes && error.archiveBytes < input.length);
        assert.ok(error.message.includes(`${error.archiveBytes} bytes, a lower bound`));
        return true;
      },
    );
    assert.deepEqual(await readdir(cwd), ["data.bin"]);
  }
});

await test("archive removes temporary output when rename fails", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "oracle-archive-rename-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, "input"), "context");
  const outputPath = join(cwd, "existing");
  await mkdir(outputPath);
  await assert.rejects(
    createContextArchive({ cwd, files: ["input"], format: "tar.gz", maxBytes: 4096, outputPath }),
    /EISDIR|EEXIST|EPERM/,
  );
  assert.deepEqual((await readdir(cwd)).sort(), ["existing", "input"]);
});

await test("archive packs tar.zst and tar.gz, respects outer and nested .gitignore, excludes secrets, and enforces root containment", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-arc-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repoDir = join(root, "repo");
  const outsideDir = join(root, "outside");
  const outDir = join(root, "out");
  await mkdir(join(repoDir, "src"), { recursive: true });
  await mkdir(join(repoDir, "secrets"), { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: repoDir });
  await writeFile(join(repoDir, ".gitignore"), "ignored-dir/\nignored-checkout/\n*.log\n");
  await mkdir(join(repoDir, "ignored-dir"), { recursive: true });
  await writeFile(join(repoDir, "ignored-dir", "junk.txt"), "should not be archived");
  await mkdir(join(repoDir, "ignored-checkout"), { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: join(repoDir, "ignored-checkout") });
  await writeFile(join(repoDir, "ignored-checkout", "ignored.txt"), "ignored by outer checkout");
  await symlink("ignored-checkout/ignored.txt", join(repoDir, "outer-ignored.txt"));
  await symlink(".", join(repoDir, "loop"));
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
  await writeFile(join(repoDir, ".oracle-context", "context.md"), "legacy agent notes\n");
  await mkdir(join(repoDir, ".artifacts"), { recursive: true });
  await writeFile(join(repoDir, ".artifacts", "shot.png"), "png\n");
  await mkdir(join(repoDir, ".crabbox"), { recursive: true });
  await writeFile(join(repoDir, ".crabbox", "token.json"), "{}\n");
  await mkdir(join(repoDir, ".terraform"), { recursive: true });
  await writeFile(join(repoDir, ".terraform", "terraform.tfstate"), "{}\n");

  // Nested git repo with its own .gitignore and in-root directory symlink.
  await mkdir(join(repoDir, "vendor", "lib"), { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: join(repoDir, "vendor", "lib") });
  await writeFile(join(repoDir, "vendor", "lib", ".gitignore"), "*.secret\n");
  await writeFile(join(repoDir, "vendor", "lib", "fixture.secret"), "ignored by nested repo\n");
  await writeFile(join(repoDir, "vendor", "lib", "index.js"), "export const vendored = true;\n");
  await symlink(join(repoDir, "ignored-dir"), join(repoDir, "vendor", "lib", "data"));
  await symlink(
    join(repoDir, "ignored-dir", "junk.txt"),
    join(repoDir, "vendor", "lib", "leak.txt"),
  );
  await mkdir(join(repoDir, "shared-target"), { recursive: true });
  await writeFile(join(repoDir, "shared-target", "util.ts"), "export const u = 1;\n");
  await writeFile(join(repoDir, "shared-target", "nested.log"), "ignored inside symlinked dir\n");
  await symlink(join(repoDir, "shared-target"), join(repoDir, "linked-dir"));

  // Symlinks targeting excluded secret/state or gitignored paths inside root must be excluded.
  await symlink(join(repoDir, "secrets"), join(repoDir, "expose-secrets"));
  await symlink(join(repoDir, ".pi"), join(repoDir, "expose-pi"));
  await symlink(join(repoDir, ".oracle-context"), join(repoDir, "expose-oracle-context"));
  await symlink(join(repoDir, ".env"), join(repoDir, "expose-env.txt"));
  await symlink(join(repoDir, "ignored-dir"), join(repoDir, "public-ignored"));
  await symlink(join(repoDir, "ignored-dir", "junk.txt"), join(repoDir, "link-ignored.txt"));
  await symlink(join(repoDir, "debug.log"), join(repoDir, "link-debug.txt"));

  await writeFile(join(outsideDir, "host-secret.txt"), "escape!\n");

  assert.equal(isExcludedRelativePath(".env"), true);
  assert.equal(isExcludedRelativePath(".env.example"), false);
  assert.equal(isExcludedRelativePath("secrets/token.txt"), true);
  assert.equal(isExcludedRelativePath(".oracle-context/context.md"), true);
  assert.equal(isExcludedRelativePath("src/app.ts"), false);

  const zstOut = join(outDir, "context.tar.zst");
  const zstRes = await createContextArchive({
    cwd: repoDir,
    files: ["."],
    format: "tar.zst",
    maxBytes: 10 * 1024 * 1024,
    outputPath: zstOut,
  });
  assert.equal(zstRes.format, "tar.zst");
  for (const included of [
    "src/app.ts",
    ".env.example",
    "vendor/lib/index.js",
    "linked-dir/util.ts",
  ]) {
    assert.ok(zstRes.includedPaths.includes(included), `expected ${included}`);
  }
  for (const excluded of [
    ".env",
    "secrets/token.txt",
    ".pypirc",
    ".scratchpad.md",
    "deploy.tfstate",
    ".pi/oracle.json",
    ".oracle-context/context.md",
    ".artifacts/shot.png",
    ".crabbox/token.json",
    ".terraform/terraform.tfstate",
    "expose-secrets/token.txt",
    "expose-pi/oracle.json",
    "expose-oracle-context/context.md",
    "expose-env.txt",
    "public-ignored/junk.txt",
    "link-ignored.txt",
    "link-debug.txt",
    "linked-dir/nested.log",
    "vendor/lib/fixture.secret",
    "vendor/lib/data/junk.txt",
    "vendor/lib/leak.txt",
    "ignored-dir/junk.txt",
    "ignored-checkout/ignored.txt",
    "outer-ignored.txt",
    "debug.log",
  ]) {
    assert.ok(!zstRes.includedPaths.includes(excluded), `unexpected ${excluded}`);
  }
  assert.ok(
    !zstRes.includedPaths.some((path) => path.startsWith("loop/")),
    "root symlink loop must be skipped",
  );

  const zstEntries = await unpackTar(zstdDecompressSync(await readFile(zstOut)));
  const appEntry = zstEntries.find((entry) => entry.header.name === "src/app.ts");
  assert.ok(appEntry?.data);
  assert.equal(new TextDecoder().decode(appEntry.data), "export const answer = 42;\n");

  const nestedRes = await createContextArchive({
    cwd: repoDir,
    files: ["vendor/lib"],
    format: "tar.gz",
    maxBytes: 10 * 1024 * 1024,
    outputPath: join(outDir, "nested.tar.gz"),
  });
  assert.deepEqual(nestedRes.includedPaths, ["vendor/lib/.gitignore", "vendor/lib/index.js"]);

  await assert.rejects(
    () =>
      createContextArchive({
        cwd: repoDir,
        files: ["ignored-checkout"],
        format: "tar.gz",
        maxBytes: 10 * 1024 * 1024,
        outputPath: join(outDir, "ignored.tar.gz"),
      }),
    /No archivable files/,
  );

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

  await writeFile(join(repoDir, "src", "big.bin"), Buffer.alloc(64 * 1024, 0x5a));
  await assert.rejects(
    () =>
      createContextArchive({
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

  await symlink(join(outsideDir, "host-secret.txt"), join(repoDir, "escape-link.txt"));
  await assert.rejects(
    () =>
      createContextArchive({
        cwd: repoDir,
        files: ["."],
        format: "tar.gz",
        maxBytes: 10 * 1024 * 1024,
        outputPath: join(outDir, "escape.tar.gz"),
      }),
    /escapes project root/i,
  );
});

await test("archive skips a cyclic symlink but keeps files in directories with excluded file extensions", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-archive-cycle-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const src = join(root, "src");
  await mkdir(join(src, "foo.db"), { recursive: true });
  await writeFile(join(src, "foo.db", "index.ts"), "export {};\n");
  await writeFile(join(src, "cache.db"), "excluded database");
  await symlink("loop", join(src, "loop"));

  const result = await createContextArchive({
    cwd: root,
    files: ["src"],
    format: "tar.gz",
    maxBytes: 4096,
    outputPath: join(root, "context.tar.gz"),
  });
  assert.deepEqual(result.includedPaths, ["src/foo.db/index.ts"]);
});

await test("archive skips symlinks to a Git checkout root without failing Git ignore checks", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-archive-root-link-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: root });
  await writeFile(join(root, "index.ts"), "export {};\n");
  await symlink(".", join(root, "root-link"));

  const result = await createContextArchive({
    cwd: root,
    files: [".", "root-link"],
    format: "tar.gz",
    maxBytes: 4096,
    outputPath: join(root, "context.tar.gz"),
  });
  assert.deepEqual(result.includedPaths, ["index.ts"]);
});

await test("archive rejects a selected file replaced by a directory before packing", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-archive-replaced-"));
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await rm(root, { recursive: true, force: true });
  });
  const file = join(root, "report.txt");
  const outDir = join(root, "out");
  await writeFile(file, "selected");
  // The output directory is created after selection and before modern-tar starts.
  const makeDirectory = fs.mkdir;
  t.mock.method(fs, "mkdir", async (path: Parameters<typeof mkdir>[0], ...rest: never[]) => {
    if (path === outDir) {
      await rm(file);
      await makeDirectory(file);
      await writeFile(join(file, ".env"), "excluded");
    }
    return makeDirectory(path, ...rest);
  });
  syncBuiltinESMExports();

  await assert.rejects(
    createContextArchive({
      cwd: root,
      files: ["."],
      format: "tar.gz",
      maxBytes: 1024 * 1024,
      outputPath: join(outDir, "context.tar.gz"),
    }),
    /no longer a regular file/,
  );
  assert.deepEqual(await readdir(outDir), []);
});

await test("archive carries collected lstat metadata into resolution instead of statting files twice", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-archive-lstat-once-"));
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await rm(root, { recursive: true, force: true });
  });
  const repoDir = join(root, "repo");
  const outDir = join(root, "out");
  await mkdir(join(repoDir, "src"), { recursive: true });
  await writeFile(join(repoDir, "src", "a.ts"), "export const a = 1;\n");
  await writeFile(join(repoDir, "src", "b.ts"), "export const b = 2;\n");
  await writeFile(join(repoDir, "src", "secret.pem"), "private\n");
  await writeFile(join(repoDir, "explicit.ts"), "export {};\n");
  await writeFile(join(repoDir, ".env"), "private\n");
  const lstat = fs.lstat;
  const counts = new Map<string, number>();
  t.mock.method(fs, "lstat", async (path: Parameters<typeof lstat>[0], ...rest: never[]) => {
    const key = String(path);
    counts.set(key, (counts.get(key) ?? 0) + 1);
    return lstat(path, ...rest);
  });
  syncBuiltinESMExports();

  const result = await createContextArchive({
    cwd: repoDir,
    files: ["src", "explicit.ts", ".env", "./.env"],
    format: "tar.gz",
    maxBytes: 10 * 1024 * 1024,
    outputPath: join(outDir, "context.tar.gz"),
  });

  assert.deepEqual(result.includedPaths, ["explicit.ts", "src/a.ts", "src/b.ts"]);
  assert.equal(result.excludedCount, 2, "the two explicit paths to .env count as one exclusion");
  const realRepoDir = await fs.realpath(repoDir);
  for (const file of ["explicit.ts", "src/a.ts", "src/b.ts", "src/secret.pem"]) {
    assert.equal(
      counts.get(join(realRepoDir, file)) ?? 0,
      file === "src/secret.pem" ? 0 : 2,
      `${file} should be lstat'd once during selection (plus once by modern-tar) when included and never when excluded`,
    );
  }
});

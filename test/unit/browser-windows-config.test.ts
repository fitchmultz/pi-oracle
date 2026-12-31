import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { once } from "node:events";
import { statSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import {
  agentBrowserEnv,
  BrowserSession,
  runAgentBrowser,
} from "../../extensions/oracle/browser.ts";
import { expectRecord, parseRecord, setTestEnv } from "../support.ts";

await test("agent-browser sees equivalent Windows settings from clean and mixed trusted config", async (t) => {
  await using cleanup = new AsyncDisposableStack();
  const root = await mkdtemp(join(tmpdir(), "obr-"));
  setTestEnv(t, "PI_ORACLE_AGENT_BROWSER_BIN", undefined);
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
  const configPath = join(root, "config.json");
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
  const options = { platform: "win32", env, timeoutMs: 5_000 } as const;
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
        timeoutMs: 5_000,
      });
    }
    assert.deepEqual(
      calls.slice(3).map(({ action, selector, value }) => ({ action, selector, value })),
      prompts.map((value) => ({ action: "fill", selector: "#prompt", value })),
    );
  });
});

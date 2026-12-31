import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  agentBrowserEnv,
  resolveAuthProfileDir,
  runAgentBrowser,
  scrubBrowserSubprocessEnv,
} from "../../extensions/oracle/browser.ts";
import { parseRecord, testDir } from "../support.ts";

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

await test("agent-browser ignores project config and ambient output formatting without mutating process.cwd()", async (t) => {
  const root = await testDir(t, "oracle-browser-config-");
  const fakeHome = join(root, "home");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: fakeHome,
    USERPROFILE: fakeHome,
  };
  delete env["PI_CODING_AGENT_DIR"];
  delete env["PI_ORACLE_DATA_DIR"];
  for (const key of Object.keys(env)) {
    if (key.startsWith("AGENT_BROWSER_")) {
      delete env[key];
    }
  }

  await t.test("ignores ambient AGENT_BROWSER_JSON and project agent-browser.json", async () => {
    const ambient = await runAgentBrowser(["--session", "oracle-config-test", "session"], {
      cwd: root,
      env: { ...env, AGENT_BROWSER_JSON: "1" },
    });
    assert.equal(ambient.stdout.trim(), "oracle-config-test");

    await writeFile(join(root, "agent-browser.json"), '{"json":true}');
    const project = await runAgentBrowser(["--session", "oracle-config-test", "session"], {
      cwd: root,
      env,
    });
    assert.equal(project.stdout.trim(), "oracle-config-test");
  });

  await t.test(
    "preserves trusted user env and config while stripping output format keys on POSIX",
    { skip: process.platform === "win32" },
    async () => {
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
      const configPath = isolated["AGENT_BROWSER_CONFIG"];
      assert.ok(configPath !== undefined && configPath.length > 0);
      assert.deepEqual(parseRecord(await readFile(configPath, "utf8")), {
        proxy: "http://proxy.internal:8080",
        caCert: "/etc/ssl/corp-ca.pem",
      });
      assert.ok(
        configPath.startsWith(join(fakeHome, ".pi", "agent", "oracle", "agent-browser-config")),
        `expected private per-user config dir, got ${configPath}`,
      );

      const tildeEnv = agentBrowserEnv(
        { ...env, PI_CODING_AGENT_DIR: "~/custom-agent" },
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
          AGENT_BROWSER_PROXY: "http://env-proxy.internal:3128",
          AGENT_BROWSER_CA_CERT: "/etc/ssl/env-ca.pem",
        },
        { ...posixCache, stripCaCert: true },
      );
      assert.equal(strippedCa["AGENT_BROWSER_PROXY"], "http://env-proxy.internal:3128");
      assert.equal(strippedCa["AGENT_BROWSER_CA_CERT"], undefined);
      assert.ok(strippedCa["AGENT_BROWSER_CONFIG"] !== undefined);
      assert.deepEqual(parseRecord(await readFile(strippedCa["AGENT_BROWSER_CONFIG"], "utf8")), {
        proxy: "http://proxy.internal:8080",
      });

      // Tampering with a cached sanitized file is detected and overwritten atomically.
      await writeFile(configPath, '{"executablePath":"/tmp/evil"}\n');
      const repaired = agentBrowserEnv(env, posixCache);
      assert.ok(repaired["AGENT_BROWSER_CONFIG"] !== undefined);
      assert.deepEqual(parseRecord(await readFile(repaired["AGENT_BROWSER_CONFIG"], "utf8")), {
        proxy: "http://proxy.internal:8080",
        caCert: "/etc/ssl/corp-ca.pem",
      });

      // Linux auth omits --profile when caCert is active; non-Linux browser launches strip caCert so --profile stays valid.
      const emptyHome = join(root, "empty-home");
      assert.equal(resolveAuthProfileDir("/tmp/prof", env, "linux"), undefined);
      assert.equal(
        resolveAuthProfileDir(
          "/tmp/prof",
          { ...env, HOME: emptyHome, AGENT_BROWSER_CA_CERT: "/etc/ca.pem" },
          "linux",
        ),
        undefined,
      );
      assert.equal(
        resolveAuthProfileDir("/tmp/prof", { ...env, HOME: emptyHome }, "linux"),
        "/tmp/prof",
      );
      assert.equal(resolveAuthProfileDir("/tmp/prof", env, "darwin"), "/tmp/prof");

      // Live CLI emits plain text even though user config had json:true.
      const res = await runAgentBrowser(["--session", "oracle-config-test", "session"], {
        cwd: root,
        env,
      });
      assert.equal(res.stdout.trim(), "oracle-config-test");
    },
  );
});

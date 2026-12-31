import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test from "node:test";
import {
  ensureChromeInstalled,
  parseEvalOutput,
  resolveAgentBrowserCommand,
  runAgentBrowser,
} from "../../extensions/oracle/browser.ts";
import { setTestEnv, testDir } from "../support.ts";

await test("browser resolves bundled agent-browser binary, runs --version, and parses eval output", async () => {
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

await test("ensureChromeInstalled checks structured chrome.installed status rather than matching CDN pass lines", async (t) => {
  const root = await testDir(t, "oracle-chrome-check-");
  const stub = join(root, "fake-agent-browser.cjs");
  await writeFile(
    stub,
    `console.log(JSON.stringify({
  checks: [
    { id: "chrome.installed", status: "fail", message: "No Chrome binary found" },
    { id: "net.chrome_cdn", status: "pass", message: "Chrome for Testing CDN reachable" },
  ],
  success: false,
}));
process.exit(1);
`,
  );
  setTestEnv(t, "PI_ORACLE_AGENT_BROWSER_BIN", stub);

  await assert.rejects(
    () => ensureChromeInstalled({ autoInstall: false }),
    /No local Chrome\/Chromium browser found/,
  );
});

await test("runAgentBrowser closes stdin and joins cancelled children", async (t) => {
  const root = await testDir(t, "oracle-browser-exec-");
  const script = join(root, "agent-browser.cjs");
  const env = { HOME: root, USERPROFILE: root, SystemRoot: process.env["SystemRoot"] };
  setTestEnv(t, "PI_ORACLE_AGENT_BROWSER_BIN", script);

  await writeFile(
    script,
    "process.stdin.on('end', () => console.log('EOF')); process.stdin.resume();",
  );
  const res = await runAgentBrowser([], { env, timeoutMs: 5_000 });
  assert.equal(res.stdout.trim(), "EOF");

  await t.test(
    "escalates beyond SIGTERM using the production delay",
    { skip: process.platform === "win32" },
    async (subtest) => {
      const spawn = subtest.mock.method(childProcess, "execFile");
      subtest.after(() => {
        subtest.mock.restoreAll();
        syncBuiltinESMExports();
      });
      syncBuiltinESMExports();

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

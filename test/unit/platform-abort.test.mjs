import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseRecord, testDir } from "../support.ts";

const platformSmoke = fileURLToPath(new URL("../../scripts/platform-smoke.mjs", import.meta.url));
const runner = new URL("../../scripts/platform-smoke/crabbox-runner.mjs", import.meta.url).href;
const posixOnly = { skip: process.platform === "win32" && "requires POSIX process-group signals" };

/** @param {import("node:test").TestContext} t @param {string} script @param {string[]} args */
async function runWithCrabbox(t, script, args) {
  const cwd = await testDir(t, "oracle-platform-abort-");
  const crabbox = join(cwd, "crabbox");
  await writeFile(crabbox, `#!/bin/sh\n${script}`, { mode: 0o700 });
  const result = spawnSync(process.execPath, args, {
    cwd,
    env: { HOME: cwd, PATH: cwd, PI_ORACLE_SMOKE_CRABBOX: crabbox },
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.ifError(result.error);
  return { cwd, result };
}

await test(
  "Crabbox timeout stays a failure if SIGTERM exits successfully",
  posixOnly,
  async (t) => {
    const { result } = await runWithCrabbox(
      t,
      `trap 'echo terminated; exit 0' TERM
/bin/sleep 3
`,
      [
        "--input-type=module",
        "--eval",
        `import { execCrabbox } from ${JSON.stringify(runner)};
       console.log(JSON.stringify(await execCrabbox(["run"], { timeout: 750 })));`,
      ],
    );
    assert.equal(result.status, 0, result.stderr);
    const timedOut = parseRecord(result.stdout);
    assert.equal(timedOut["stdout"], "terminated\n");
    assert.equal(timedOut["timedOut"], true);
    assert.equal(timedOut["code"], 124);
  },
);

await test("SIGTERM during warmup drains a late lease before exiting", posixOnly, async (t) => {
  const { cwd, result } = await runWithCrabbox(
    t,
    `case "$1" in
  warmup)
    trap 'echo "leased interrupted-lease"; exit 0' TERM
    kill -TERM "$PPID"
    /bin/sleep 3 ;;
  run) echo called > unexpected-run ;;
  stop)
    while [ "$#" -gt 0 ]; do
      if [ "$1" = "--id" ]; then echo "$2" >> stopped; exit 0; fi
      shift
    done
    exit 9 ;;
  *) exit 9 ;;
esac
`,
    [platformSmoke, "run", "--target", "ubuntu", "--suite", "real-extension"],
  );
  assert.equal(result.status, 143, result.stderr);
  assert.equal(await readFile(join(cwd, "stopped"), "utf8"), "interrupted-lease\n");
  await assert.rejects(readFile(join(cwd, "unexpected-run")), { code: "ENOENT" });
});

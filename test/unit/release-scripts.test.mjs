import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import pkg from "../../package.json" with { type: "json" };
import { testDir } from "../support.ts";

await test("release verification and doctor gate both platforms; real smoke defaults to packed", async (t) => {
  const cwd = await testDir(t, "oracle-release-scripts-");
  await mkdir(join(cwd, "scripts"));
  await writeFile(
    join(cwd, "package.json"),
    JSON.stringify({
      scripts: { ...pkg.scripts, "verify:oracle": "node scripts/verify.mjs" },
    }),
  );
  const probe = `
    import { appendFileSync } from "node:fs";
    import { basename } from "node:path";
    const args = process.argv.slice(2);
    const target = args.indexOf("--target");
    if (target !== -1) args[target + 1] = args[target + 1].split(",").sort().join(",");
    const step = [basename(process.argv[1], ".mjs"), ...args].join(" ");
    appendFileSync("steps", step + "\\n");
    if (step === process.env.FAIL_STEP) process.exitCode = 1;
  `;
  for (const script of ["verify", "platform-smoke", "oracle-real-smoke"]) {
    await writeFile(join(cwd, "scripts", `${script}.mjs`), probe);
  }
  /** @type {[string, string, string[]][]} */
  const cases = [
    ["release:check", "verify", ["verify"]],
    ["release:check", "platform-smoke doctor", ["verify", "platform-smoke doctor"]],
    [
      "release:check",
      "",
      ["verify", "platform-smoke doctor", "platform-smoke run --target macos,ubuntu"],
    ],
    ["smoke:real", "", ["oracle-real-smoke run --mode packed"]],
    ["smoke:real:source", "", ["oracle-real-smoke run --mode source"]],
  ];
  for (const [script, fail, expected] of cases) {
    await writeFile(join(cwd, "steps"), "");
    const result = spawnSync(process.execPath, ["--run", script], {
      cwd,
      env: { HOME: cwd, PATH: process.env["PATH"], FAIL_STEP: fail, npm_config_offline: "true" },
      encoding: "utf8",
    });
    assert.ifError(result.error);
    assert.equal(result.status, fail === "" ? 0 : 1, result.stderr);
    assert.deepEqual((await readFile(join(cwd, "steps"), "utf8")).trim().split("\n"), expected);
  }
});

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildTargetBaseArgs } from "../../scripts/platform-smoke/crabbox-runner.mjs";
import { setTestEnv, testDir } from "../support.ts";

const platformSmoke = fileURLToPath(new URL("../../scripts/platform-smoke.mjs", import.meta.url));
const realSmoke = fileURLToPath(new URL("../../scripts/oracle-real-smoke.mjs", import.meta.url));

await test("release and smoke CLIs offer offline help and reject mistyped options", async (t) => {
  const cwd = await testDir(t, "oracle-cli-");
  const scripts = fileURLToPath(new URL("../../scripts/", import.meta.url));
  for (const name of [
    "check-pins",
    "release-qualification",
    "platform-smoke",
    "oracle-real-smoke",
  ]) {
    /** @param {string} option */
    const invoke = (option) =>
      spawnSync(process.execPath, [join(scripts, `${name}.mjs`), option], {
        cwd,
        env: { HOME: cwd, PATH: cwd },
        encoding: "utf8",
      });
    const help = invoke("--help");
    assert.equal(help.status, 0, `${name}: ${help.stderr}`);
    assert.match(help.stdout, /usage:/i, name);
    const typo = invoke("--targte");
    assert.equal(typo.status, 1, name);
    assert.match(typo.stderr, /unknown (option|argument)/i, name);
  }
});

await test("platform smoke rejects invalid or empty target selections", async (t) => {
  const cwd = await testDir(t, "oracle-platform-cli-");
  for (const command of ["doctor", "run"]) {
    for (const { target, message } of [
      { target: "not-a-target", message: /unsupported target: not-a-target/ },
      { target: ",,", message: /--target did not resolve to any targets/ },
    ]) {
      const result = spawnSync(process.execPath, [platformSmoke, command, "--target", target], {
        cwd,
        env: { HOME: cwd, PATH: cwd, PI_ORACLE_SMOKE_CRABBOX: join(cwd, "missing-crabbox") },
        encoding: "utf8",
        timeout: 15_000,
      });
      assert.ifError(result.error);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, message);
    }
  }
});

await test("real smoke refuses OpenRouter even without a model-agent run", async (t) => {
  const cwd = await testDir(t, "oracle-real-smoke-cli-");
  for (const command of ["doctor", "run"]) {
    const result = spawnSync(process.execPath, [realSmoke, command, "--mode", "source"], {
      cwd,
      env: {
        HOME: cwd,
        PATH: cwd,
        PI_HOST_CLI: join(cwd, "missing-pi"),
        PI_ORACLE_REAL_TEST_PROVIDER: "openrouter",
        PI_ORACLE_REAL_TEST_MODEL_AGENT: "0",
      },
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /OpenRouter is unsupported by pi-oracle repository policy/);
  }
});

await test("macOS SSH options support the default port and explicit overrides", (t) => {
  setTestEnv(t, "PI_ORACLE_SMOKE_MAC_PORT", undefined);
  setTestEnv(t, "PI_ORACLE_SMOKE_MAC_WORK_ROOT", undefined);
  assert.match(buildTargetBaseArgs("macos").join(" "), /--static-port 22\b/);

  process.env["PI_ORACLE_SMOKE_MAC_PORT"] = "2201";
  process.env["PI_ORACLE_SMOKE_MAC_WORK_ROOT"] = "/ci/custom-work";
  const args = buildTargetBaseArgs("macos").join(" ");
  assert.match(args, /--static-port 2201\b/);
  assert.match(args, /--static-work-root \/ci\/custom-work\b/);
});

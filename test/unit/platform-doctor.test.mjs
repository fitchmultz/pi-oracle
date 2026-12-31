import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { testDir } from "../support.ts";

const platformSmoke = fileURLToPath(new URL("../../scripts/platform-smoke.mjs", import.meta.url));
const posixOnly = { skip: process.platform === "win32" && "requires executable POSIX fixtures" };

/** @param {import("node:test").TestContext} t @param {NodeJS.ProcessEnv} env */
async function runDoctor(t, env) {
  const cwd = await testDir(t, "oracle-platform-doctor-");
  const crabbox = join(cwd, "crabbox");
  await writeFile(
    crabbox,
    `#!/bin/sh
case "$1" in
  --version) echo 0.84.0 ;;
  providers) echo local-container ;;
  doctor)
    if [ -n "$FAKE_DOCTOR_REPLY" ]; then echo "$FAKE_DOCTOR_REPLY"; else echo '{"ok":true}'; fi ;;
  run)
    if [ -n "$FAKE_PROBE_FAILURE" ]; then
      echo 'timed out waiting for SSH during before command' >&2
      exit 5
    fi
    echo tools-ok ;;
  *) exit 9 ;;
esac
`,
    { mode: 0o700 },
  );
  const tool = join(cwd, "host-tool");
  await writeFile(
    tool,
    `#!/bin/sh
case "$1" in
  --version|info) echo v26.15.1 ;;
  pack) echo '[{"files":[{"path":"package.json"}]}]' ;;
  branch) echo fixture ;;
  check-ignore|ls-files|status) exit 0 ;;
  *) exit 9 ;;
esac
`,
    { mode: 0o700 },
  );
  await Promise.all(
    ["docker", "node", "npm", "git", "tar", "rsync"].map((name) => symlink(tool, join(cwd, name))),
  );
  const result = spawnSync(process.execPath, [platformSmoke, "doctor", "--target", "ubuntu"], {
    cwd,
    env: { HOME: cwd, PATH: cwd, PI_ORACLE_SMOKE_CRABBOX: crabbox, ...env },
    encoding: "utf8",
    timeout: 20_000,
  });
  assert.ifError(result.error);
  return result;
}

await test(
  "doctor reports both an invalid Crabbox health verdict and a failed target probe",
  posixOnly,
  async (t) => {
    const result = await runDoctor(t, {
      FAKE_DOCTOR_REPLY: '{"ok":"false"}',
      FAKE_PROBE_FAILURE: "1",
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /could not parse local-container Crabbox doctor JSON/);
    assert.match(
      result.stderr,
      /ubuntu required target tools missing or probe failed.*Crabbox exit 5.*timed out waiting for SSH during before command/,
    );
  },
);

await test(
  "doctor accepts Anthropic OAuth without an API key and redacts it",
  posixOnly,
  async (t) => {
    const result = await runDoctor(t, {
      PI_ORACLE_REAL_TEST_MODEL_AGENT: "1",
      PI_ORACLE_REAL_TEST_PROVIDER: "anthropic",
      ANTHROPIC_OAUTH_TOKEN: "oauth-fixture-value",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /ANTHROPIC_OAUTH_TOKEN = \(present, redacted\)/);
    assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /oauth-fixture-value/);
  },
);

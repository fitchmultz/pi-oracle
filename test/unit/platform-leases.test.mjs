import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import config from "../../platform-smoke.config.mjs";
import { readAssertions } from "../../scripts/platform-smoke/assertions.mjs";
import { writeManifest } from "../../scripts/platform-smoke/artifacts.mjs";
import { expectRecord, parseRecord, testDir } from "../support.ts";

const posixOnly = { skip: process.platform === "win32" && "requires executable POSIX fixtures" };
const targets = new URL("../../scripts/platform-smoke/targets.mjs", import.meta.url).href;

/** @param {import("node:test").TestContext} t @param {NodeJS.ProcessEnv} [env] */
async function runLease(t, env) {
  const cwd = await testDir(t, "oracle-platform-lease-");
  const crabbox = join(cwd, "crabbox");
  await writeFile(
    crabbox,
    `#!/bin/sh
command=$1
shift
case "$command" in
  warmup) echo 'leased fixture-lease' ;;
  run)
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --allow-env) shift; echo "$1" >> forwarded ;;
        --local-container-image) shift; echo "$1" > image ;;
        --shell) shift; exec /bin/bash -c "$1" ;;
      esac
      shift
    done
    exit 9 ;;
  stop)
    if [ -n "$FAKE_STOP_SECRET" ]; then echo 'FAKE_STOP_TOKEN=abcdefghijklmnop1234' >&2; fi
    exit "\${FAKE_STOP_CODE:-0}" ;;
  *) exit 9 ;;
esac
`,
    { mode: 0o700 },
  );
  await writeFile(
    join(cwd, "npm"),
    `#!/bin/sh
case "$*" in
  "ci --ignore-scripts") /bin/mkdir node_modules ;;
  "run smoke:real:doctor")
    if [ -n "$FAKE_DOCTOR_FAILURE" ]; then exit 7; fi
    printf 'Oracle real smoke doctor: provider: %s; model: %s; agent: %s\\n' \\
      "$PI_ORACLE_REAL_TEST_PROVIDER" "$PI_ORACLE_REAL_TEST_MODEL" "$PI_ORACLE_REAL_TEST_MODEL_AGENT" ;;
  "run smoke:real:packed")
    echo 'mode=packed extension=./node_modules/pi-oracle'
    echo 'Oracle real smoke passed: fixture-run' ;;
  *) exit 9 ;;
esac
`,
    { mode: 0o700 },
  );
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `
        import { runTargetSuites } from ${JSON.stringify(targets)};
        const result = await runTargetSuites({ artifactRoot: "artifacts" }, "ubuntu", ["real-extension"]);
        console.log(JSON.stringify(result));
      `,
    ],
    {
      cwd,
      env: {
        HOME: cwd,
        PATH: cwd,
        PI_ORACLE_SMOKE_CRABBOX: crabbox,
        PI_ORACLE_SMOKE_UBUNTU_IMAGE: "fixture-image",
        ...env,
      },
      encoding: "utf8",
      timeout: 15_000,
    },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const { ok, results } = parseRecord(result.stdout.trimEnd().split("\n").at(-1) ?? "");
  assert.ok(Array.isArray(results));
  /** @type {unknown[]} */
  const suites = results;
  const [suite, cleanup] = suites;
  expectRecord(suite);
  const suiteDir = suite["suiteDir"];
  assert.ok(typeof suiteDir === "string");
  const checks = readAssertions(suiteDir).checks;
  return { cwd, ok, suite, suiteDir, checks, cleanup };
}

for (const { name, env, provider, model, modelAgent, credential } of [
  {
    name: "leaves provider credentials out by default",
    env: {},
    provider: config.realSmoke.defaultProvider,
    model: config.realSmoke.defaultModel,
    modelAgent: "",
  },
  {
    name: "forwards the default provider key when the agent is enabled",
    env: { PI_ORACLE_REAL_TEST_MODEL_AGENT: "1" },
    provider: config.realSmoke.defaultProvider,
    model: config.realSmoke.defaultModel,
    modelAgent: "1",
    credential: "OPENAI_API_KEY",
  },
  {
    name: "forwards only the selected provider's key",
    env: {
      PI_ORACLE_REAL_TEST_MODEL_AGENT: "1",
      PI_ORACLE_REAL_TEST_PROVIDER: "google",
      PI_ORACLE_REAL_TEST_MODEL: "fixture's model",
    },
    provider: "google",
    model: "fixture's model",
    modelAgent: "1",
    credential: "GEMINI_API_KEY",
  },
]) {
  await test(`packed real smoke ${name}`, posixOnly, async (t) => {
    const { cwd, ok, checks, suiteDir } = await runLease(t, env);
    assert.equal(ok, true, JSON.stringify(checks));
    assert.equal(checks.find((check) => check.id === "lease-stop")?.ok, true);
    assert.equal((await readFile(join(cwd, "image"), "utf8")).trim(), "fixture-image");
    const forwarded = (await readFile(join(cwd, "forwarded"), "utf8")).trim().split("\n");
    assert.deepEqual(
      Object.values(config.realSmoke.authEnvByProvider)
        .flat()
        .filter((key) => forwarded.includes(key)),
      credential === undefined ? [] : [credential],
    );
    const stdout = await readFile(join(suiteDir, "crabbox.stdout.txt"), "utf8");
    assert.ok(stdout.includes(`provider: ${provider}; model: ${model}; agent: ${modelAgent}\n`));
  });
}

await test(
  "a real-smoke doctor failure blocks the packed run but still releases the lease",
  posixOnly,
  async (t) => {
    const { ok, checks, suiteDir } = await runLease(t, { FAKE_DOCTOR_FAILURE: "1" });
    assert.equal(ok, false);
    assert.equal(checks.find((check) => check.id === "lease-stop")?.ok, true);
    const stdout = await readFile(join(suiteDir, "crabbox.stdout.txt"), "utf8");
    assert.doesNotMatch(stdout, /Oracle real smoke passed:/);
  },
);

await test(
  "failed lease stop fails the suite and leaves cleanup evidence",
  posixOnly,
  async (t) => {
    const { ok, suite, checks, suiteDir, cleanup } = await runLease(t, { FAKE_STOP_CODE: "3" });
    assert.equal(ok, false);
    assert.equal(suite["ok"], false);
    assert.equal(checks.find((check) => check.id === "lease-stop")?.error, "stop exit 3");
    expectRecord(cleanup);
    assert.equal(cleanup["ok"], false);
    const manifest = parseRecord(await readFile(join(suiteDir, "artifact-manifest.json"), "utf8"));
    assert.deepEqual(manifest["missing"], []);
    assert.ok(
      Array.isArray(manifest["expected"]) &&
        manifest["expected"].includes("crabbox.stop.exit-code.txt"),
    );
    assert.match(await readFile(join(suiteDir, "failures.md"), "utf8"), /stop exit 3/);
  },
);

await test(
  "secret evidence from a successful lease stop still fails the run",
  posixOnly,
  async (t) => {
    const { ok, suite, checks, suiteDir } = await runLease(t, { FAKE_STOP_SECRET: "1" });
    assert.equal(ok, false);
    assert.equal(suite["ok"], false);
    assert.equal(checks.find((check) => check.id === "lease-stop")?.ok, true);
    assert.equal(checks.find((check) => check.id === "no-secrets")?.ok, false);
    assert.match(
      await readFile(join(suiteDir, "redaction-violations.json"), "utf8"),
      /crabbox\.stop\.stderr\.txt: potential secret environment assignment/,
    );
  },
);

await test("smoke evidence manifest reports missing artifacts", async (t) => {
  const cwd = await testDir(t, "oracle-platform-manifest-");
  await writeFile(join(cwd, "present.txt"), "ok\n");
  const manifest = writeManifest(cwd, ["present.txt", "missing.txt"]);
  assert.deepEqual(manifest.missing, ["missing.txt"]);
  assert.ok(manifest.expected.includes("artifact-manifest.json"));
});

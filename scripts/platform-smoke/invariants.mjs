#!/usr/bin/env node
// Cheap invariant tests for the platform-smoke harness.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import config from "../../platform-smoke.config.mjs";
import { readAssertions } from "./assertions.mjs";
import { isRecord, readObject, stringList, writeManifest } from "./artifacts.mjs";
import { buildTargetBaseArgs } from "./crabbox-runner.mjs";
import { buildPlatformBuildCommand, buildRealExtensionCommand } from "./targets.mjs";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

/** @param {string[]} args */
function runNode(args) {
  return spawnSync(process.execPath, args, { cwd: repoRoot, encoding: "utf8" });
}

function testHelpTextIncludesTargetsAndExamples() {
  const result = runNode(["scripts/platform-smoke.mjs", "--help"]);
  assert.equal(result.status, 0, `help should exit cleanly: ${result.stderr}`);
  assert.match(result.stdout, /Supported: macos,ubuntu/, "help should list supported targets");
  assert.match(
    result.stdout,
    /--suite\s+Suite name\. Supported: platform-build,real-extension/,
    "help should list supported suites",
  );
  assert.match(result.stdout, /npm run release:check/, "help should name the full release gate");
  assert.match(
    result.stdout,
    /PI_ORACLE_SMOKE_CRABBOX/,
    "help should document platform-smoke env knobs",
  );
}

function testTargetSelection() {
  for (const command of ["doctor", "run"]) {
    const result = withEnv({ PI_ORACLE_SMOKE_CRABBOX: "/nonexistent/crabbox" }, () =>
      runNode(["scripts/platform-smoke.mjs", command, "--target", "not-a-target"]),
    );
    assert.notEqual(
      result.status,
      0,
      `${command}: unsupported targets should fail before Crabbox runs`,
    );
    assert.ifError(result.error);
    assert.match(`${result.stdout}\n${result.stderr}`, /unsupported target: not-a-target/);
  }
}

function testEmptyTargetSelectionRejected() {
  for (const command of ["doctor", "run"]) {
    const result = withEnv({ PI_ORACLE_SMOKE_CRABBOX: "/nonexistent/crabbox" }, () =>
      runNode(["scripts/platform-smoke.mjs", command, "--target", ",,"]),
    );
    assert.notEqual(
      result.status,
      0,
      `${command}: an empty target selection must fail instead of running nothing`,
    );
    assert.ifError(result.error);
    assert.match(`${result.stdout}\n${result.stderr}`, /--target did not resolve to any targets/);
  }
}

function testTargetToolProbeReportsCrabboxFailure() {
  const dir = mkdtempSync(join(tmpdir(), "pi-oracle-doctor-invariants-"));
  try {
    const crabbox = join(dir, "crabbox");
    writeFileSync(
      crabbox,
      `#!/bin/sh
case "$1" in
  --version) echo 0.84.0 ;;
  providers) echo local-container ;;
  doctor) echo '{"ok":true}' ;;
  run) echo 'timed out waiting for SSH during before command' >&2; exit 5 ;;
  *) exit 9 ;;
esac
`,
      { mode: 0o700 },
    );
    writeFileSync(join(dir, "docker"), "#!/bin/sh\necho stub-docker\n", { mode: 0o700 });
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
      import { runDoctor } from "./scripts/platform-smoke/doctor.mjs";
      await runDoctor({ requiredTargets: ["ubuntu"], artifactRoot: process.argv[1] });
    `,
        join(dir, "artifacts"),
      ],
      {
        cwd: repoRoot,
        encoding: "utf8",
        env: {
          ...process.env,
          PI_ORACLE_SMOKE_CRABBOX: crabbox,
          PATH: `${dir}:${String(process.env["PATH"])}`,
        },
      },
    );
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr);
    assert.match(
      result.stderr,
      /ubuntu required target tools missing or probe failed.*Crabbox exit 5.*timed out waiting for SSH during before command/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function testPackedInstallCommandRendering() {
  const command = buildPlatformBuildCommand(
    "ubuntu",
    config.packageName,
    config.nodeValidationMajor,
  );
  assert.match(
    command,
    /npm ci --ignore-scripts\n/,
    "platform-build should run npm ci --ignore-scripts without merging stderr into stdout",
  );
  assert.doesNotMatch(
    command,
    /command -v agent-browser/,
    "platform-build must require the bundled agent-browser binary",
  );
  assert.match(
    command,
    /verify:oracle:platform/,
    "platform-build should run the platform-focused verification gate",
  );
  assert.doesNotMatch(
    command,
    /npm test/,
    "platform-build should not run the full local iteration gate on every target",
  );
  assert.match(
    command,
    /npm run build:worker/,
    "platform-build should build the worker explicitly before packing",
  );
  assert.match(
    command,
    /npm pack --ignore-scripts --silent/,
    "platform-build should pack the package with --ignore-scripts",
  );
  assert.match(
    command,
    /npm install --ignore-scripts --no-save/,
    "platform-build should install the packed tarball with --ignore-scripts",
  );
  assert.match(
    command,
    /install -l \.\/node_modules\/pi-oracle/,
    "platform-build should install through pi's package path",
  );
  assert.doesNotMatch(
    command,
    /\bpi\s+(?:-e|--extension)\s+\./,
    "release proof must not use pi -e/--extension source shortcuts",
  );
}

function testRealExtensionPackedInstallRendering() {
  const command = buildRealExtensionCommand("ubuntu", config);
  assert.match(
    command,
    /^set -euo pipefail$/m,
    "real-extension suite must enable errexit, nounset, and pipefail",
  );
  assert.match(
    command,
    /npm ci --ignore-scripts; fi \\\n {2}&& npm run smoke:real:doctor \\\n {2}&& npm run smoke:real:packed/,
    "real-extension suite must chain npm ci --ignore-scripts, doctor, and packed with &&",
  );
  assert.doesNotMatch(
    command,
    /smoke:real:source|extensions\/oracle\/index\.ts|\bpi\s+-e\b/,
    "required real-extension suite must not use source extension loading",
  );
}

function testDockerfilePinsAndConfigConsistency() {
  const dockerfile = readFileSync(
    join(repoRoot, "scripts", "platform-smoke", "Dockerfile.ubuntu"),
    "utf8",
  );
  const pkg = readObject(join(repoRoot, "package.json"));
  const expectedPm = pkg["packageManager"];
  assert(typeof expectedPm === "string", "package.json must declare string packageManager");

  /** @type {Set<string>} */
  const aliases = new Set();
  /** @type {string | null} */
  let lastExternalFrom = null;
  for (const rawLine of dockerfile.split(/\r?\n/)) {
    const line = rawLine.trim();
    const fromMatch = line.match(
      /^FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+([A-Za-z0-9._-]+))?$/i,
    );
    if (fromMatch !== null) {
      const image = fromMatch[1] ?? "";
      const alias = fromMatch[2];
      if (!aliases.has(image.toLowerCase())) {
        assert.match(
          image,
          /@sha256:[0-9a-f]{64}$/,
          `Dockerfile external FROM must be digest-pinned: ${image}`,
        );
        lastExternalFrom = image;
      }
      if (alias !== undefined && alias !== "") {
        aliases.add(alias.toLowerCase());
      }
    }
  }
  assert.equal(
    lastExternalFrom,
    config.ubuntuContainerBaseImage,
    "platform-smoke.config.mjs ubuntuContainerBaseImage must match final external FROM in Dockerfile.ubuntu",
  );
  assert.match(
    dockerfile,
    new RegExp(
      `^RUN\\s+npm\\s+install\\s+-g\\s+--ignore-scripts\\s+${expectedPm.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`,
      "m",
    ),
    `Dockerfile.ubuntu must install ${expectedPm} with --ignore-scripts`,
  );

  const pinsCheck = runNode(["scripts/check-pins.mjs"]);
  assert.equal(pinsCheck.status, 0, `scripts/check-pins.mjs failed: ${pinsCheck.stderr}`);
}

function testManifestFailure() {
  const dir = mkdtempSync(join(tmpdir(), "pi-oracle-manifest-test-"));
  try {
    writeFileSync(join(dir, "present.txt"), "ok\n");
    const manifest = writeManifest(dir, ["present.txt", "missing.txt"]);
    assert.deepEqual(
      manifest.missing,
      /** @type {const} */ (["missing.txt"]),
      "missing manifest entries should be reported",
    );
    assert(
      manifest.expected.includes("artifact-manifest.json"),
      "manifest should require itself as an artifact",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * @template T
 * @param {Record<string, string | undefined>} overrides
 * @param {() => T} run
 */
function withEnv(overrides, run) {
  const names = Object.keys(overrides);
  /** @type {Record<string, string | undefined>} */
  const saved = {};
  for (const name of names) {
    saved[name] = process.env[name];
    if (overrides[name] === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = overrides[name];
    }
  }
  try {
    return run();
  } finally {
    for (const name of names) {
      if (saved[name] === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = saved[name];
      }
    }
  }
}

function testTargetBaseArgsEnvOverrides() {
  withEnv(
    {
      PI_ORACLE_SMOKE_UBUNTU_IMAGE: undefined,
      PI_ORACLE_SMOKE_MAC_WORK_ROOT: undefined,
      PI_ORACLE_SMOKE_MAC_PORT: undefined,
    },
    () => {
      const baseline = buildTargetBaseArgs("ubuntu", {});
      assert.deepEqual(
        baseline,
        /** @type {const} */ ([
          "--provider",
          "local-container",
          "--target",
          "linux",
          "--local-container-image",
          "pi-oracle-platform-smoke:node26.15.1",
        ]),
        "default ubuntu target args should use the documented default image",
      );

      process.env["PI_ORACLE_SMOKE_UBUNTU_IMAGE"] = "invariants-custom-image";
      let args = buildTargetBaseArgs("ubuntu", {});
      assert(
        args.includes("invariants-custom-image"),
        "PI_ORACLE_SMOKE_UBUNTU_IMAGE override should reach target args",
      );

      args = buildTargetBaseArgs("macos", {});
      assert.equal(args[args.indexOf("--static-port") + 1], "22", "macOS SSH defaults to port 22");

      process.env["PI_ORACLE_SMOKE_MAC_WORK_ROOT"] = "/invariants/custom-work";
      process.env["PI_ORACLE_SMOKE_MAC_PORT"] = "2201";
      args = buildTargetBaseArgs("macos", {});
      assert(
        args.includes("/invariants/custom-work"),
        "PI_ORACLE_SMOKE_MAC_WORK_ROOT override should reach target args",
      );
      assert.equal(
        args[args.indexOf("--static-port") + 1],
        "2201",
        "PI_ORACLE_SMOKE_MAC_PORT reaches Crabbox",
      );
    },
  );
}

const DRIVER_SOURCE = [
  "import { writeFileSync } from 'node:fs';",
  "import { pathToFileURL } from 'node:url';",
  "const [targetsPath, artifactRoot, payloadPath] = process.argv.slice(2);",
  "const { runTargetSuites } = await import(pathToFileURL(targetsPath).href);",
  "const config = {",
  "  packageName: 'pi-oracle',",
  "  artifactRoot,",
  `  realSmoke: ${JSON.stringify(config.realSmoke)},`,
  "};",
  "const result = await runTargetSuites(config, 'ubuntu', ['real-extension']);",
  "writeFileSync(payloadPath, `${JSON.stringify({",
  "  ok: result.ok,",
  "  results: result.results.map((entry) => ({ ok: entry.ok, suiteDir: entry.suiteDir })),",
  "})}\n`);",
].join("\n");

/** @param {string} argvLogPath */
function fakeCrabboxScript(argvLogPath) {
  return [
    "#!/bin/sh",
    `printf '%s\\n' "$*" >> ${JSON.stringify(argvLogPath)}`,
    'case "$1" in',
    "  warmup)",
    "    printf '%s\\n' 'leased invariants-fake-lease'",
    "    exit 0",
    "    ;;",
    "  run)",
    '    printf "Oracle real smoke doctor ok provider: %s\\n" "${PI_ORACLE_REAL_TEST_PROVIDER:-openai}"',
    "    printf '%s\\n' 'mode=packed extension=./node_modules/pi-oracle'",
    "    printf '%s\\n' 'Oracle real smoke passed: invariants-fake-run'",
    "    exit 0",
    "    ;;",
    "  stop)",
    '    if [ -n "${FAKE_STOP_FAILURE:-}" ]; then',
    "      printf '%s\\n' 'stop failed FAKE_STOP_TOKEN=abcdefghijklmnop1234' >&2",
    "      exit 3",
    "    fi",
    '    if [ -n "${FAKE_STOP_SECRET:-}" ]; then',
    "      printf '%s\\n' 'FAKE_STOP_TOKEN=abcdefghijklmnop1234' >&2",
    "      exit 0",
    "    fi",
    "    printf '%s\\n' 'stopped'",
    "    exit 0",
    "    ;;",
    "esac",
    "printf '%s\\n' \"unexpected subcommand: $1\" >&2",
    "exit 9",
    "",
  ].join("\n");
}

/**
 * @param {unknown} value
 * @returns {value is {ok: boolean, suiteDir: string}}
 */
function isSuite(value) {
  return (
    isRecord(value) && typeof value["ok"] === "boolean" && typeof value["suiteDir"] === "string"
  );
}

/** @param {{dir:string, modelAgent:boolean, provider?:string, model?:string}} options */
function runFakeLeaseSuites({ dir, modelAgent, provider, model }) {
  const runRoot = mkdtempSync(join(dir, "run-"));
  const argvLog = join(runRoot, "argv.log");
  const fakeCrabbox = join(runRoot, "crabbox");
  const artifactRoot = join(runRoot, "artifacts");
  const payloadPath = join(runRoot, "payload.json");
  const driverPath = join(runRoot, "driver.mjs");
  writeFileSync(fakeCrabbox, fakeCrabboxScript(argvLog), { mode: 0o700 });
  chmodSync(fakeCrabbox, 0o700);
  writeFileSync(driverPath, DRIVER_SOURCE);
  const childEnv = { ...process.env };
  childEnv["PI_ORACLE_SMOKE_CRABBOX"] = fakeCrabbox;
  childEnv["PI_ORACLE_SMOKE_UBUNTU_IMAGE"] = "invariants-override-image";
  delete childEnv["PI_ORACLE_REAL_TEST_PROVIDER"];
  delete childEnv["PI_ORACLE_REAL_TEST_MODEL"];
  delete childEnv["PI_ORACLE_REAL_TEST_MODEL_AGENT"];
  if (modelAgent) {
    childEnv["PI_ORACLE_REAL_TEST_MODEL_AGENT"] = "1";
  }
  if (provider !== undefined && provider !== "") {
    childEnv["PI_ORACLE_REAL_TEST_PROVIDER"] = provider;
  }
  if (model !== undefined && model !== "") {
    childEnv["PI_ORACLE_REAL_TEST_MODEL"] = model;
  }
  const result = spawnSync(
    process.execPath,
    [
      driverPath,
      join(repoRoot, "scripts", "platform-smoke", "targets.mjs"),
      artifactRoot,
      payloadPath,
    ],
    {
      cwd: repoRoot,
      encoding: "utf8",
      env: childEnv,
    },
  );
  assert.equal(result.status, 0, `fake-lease driver should exit cleanly: ${result.stderr}`);
  const { ok, results } = readObject(payloadPath);
  assert.equal(typeof ok, "boolean");
  assert(Array.isArray(results) && results.every(isSuite));
  const [suite, leaseCleanup] = results;
  assert.ok(suite, "multi-suite run should record the executed suite result");
  return { ok, suite, leaseCleanup, argvLog };
}

function testLeaseStopFailureSurfacesAndRescansEvidence() {
  // This fixture launches an executable POSIX shell script.
  if (process.platform === "win32") {
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "pi-oracle-stop-invariants-"));
  const savedStopFailure = process.env["FAKE_STOP_FAILURE"];
  const savedStopSecret = process.env["FAKE_STOP_SECRET"];
  try {
    checkStopFailure(dir);
    delete process.env["FAKE_STOP_FAILURE"];
    checkCleanStop(dir);
    checkStopSecret(dir);
  } finally {
    if (savedStopFailure === undefined) {
      delete process.env["FAKE_STOP_FAILURE"];
    } else {
      process.env["FAKE_STOP_FAILURE"] = savedStopFailure;
    }
    if (savedStopSecret === undefined) {
      delete process.env["FAKE_STOP_SECRET"];
    } else {
      process.env["FAKE_STOP_SECRET"] = savedStopSecret;
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

/** @param {string} dir */
function checkStopFailure(dir) {
  // Failing stop with a secret in stop stderr: the failure must surface in
  // the overall result, per-suite assertions, and the appended stop evidence
  // must be rescanned for secrets after it exists.
  process.env["FAKE_STOP_FAILURE"] = "1";
  const failure = runFakeLeaseSuites({ dir, modelAgent: false });
  assert.equal(failure.ok, false, "a failing lease stop must fail the overall multi-suite result");
  const { suite, leaseCleanup } = failure;
  const suiteChecks = readAssertions(suite.suiteDir).checks;
  const leaseStop = suiteChecks.find((check) => check.id === "lease-stop");
  assert.ok(
    leaseStop && !leaseStop.ok && leaseStop.error === "stop exit 3",
    `failing stop must be recorded as a lease-stop assertion failure, got ${JSON.stringify(leaseStop)}`,
  );
  const noSecrets = suiteChecks.find((check) => check.id === "no-secrets");
  assert.ok(
    noSecrets && !noSecrets.ok,
    "secrets in appended stop output must fail the suite's no-secrets assertion",
  );
  const violationsPath = join(suite.suiteDir, "redaction-violations.json");
  assert.ok(
    existsSync(violationsPath),
    "stop-output secrets must be recorded in redaction-violations.json",
  );
  const violations = stringList(JSON.parse(readFileSync(violationsPath, "utf8")));
  assert(
    violations.some((entry) => entry.includes("crabbox.stop.stderr.txt")),
    `recorded violations must attribute the stop-secret to its artifact, got ${JSON.stringify(violations)}`,
  );
  assert.ok(
    existsSync(join(suite.suiteDir, "crabbox.stop.exit-code.txt")),
    "stop artifacts must be appended to the suite directory",
  );
  assert.ok(
    existsSync(join(suite.suiteDir, "failures.md")),
    "a failing stop must leave a failures.md trail",
  );
  assert.ok(leaseCleanup && !leaseCleanup.ok, "a failing stop must surface a lease-cleanup result");
  assert.match(
    readFileSync(failure.argvLog, "utf8"),
    /invariants-override-image/,
    "target base args must deliver the env image override to the actual crabbox wrapper",
  );
}

/** @param {string} dir */
function checkCleanStop(dir) {
  // Clean stop: lease-stop passes, evidence stays clean, and the suite stays green.
  const clean = runFakeLeaseSuites({ dir, modelAgent: true });
  assert.equal(
    clean.ok,
    true,
    `a clean stop must keep the suite green, got ${JSON.stringify(readFileSync(join(clean.suite.suiteDir, "assertions.json"), "utf8"))}`,
  );
  const cleanSuite = clean.suite;
  const cleanLeaseStop = readAssertions(cleanSuite.suiteDir).checks.find(
    (check) => check.id === "lease-stop",
  );
  assert.ok(
    cleanLeaseStop && cleanLeaseStop.ok,
    "a clean stop must be recorded as a passing lease-stop assertion",
  );
  assert.ok(
    !existsSync(join(cleanSuite.suiteDir, "redaction-violations.json")),
    "clean stop evidence must not create redaction violations",
  );
  const cleanArgv = readFileSync(clean.argvLog, "utf8");
  assert.match(
    cleanArgv,
    /--allow-env OPENAI_API_KEY/,
    "opt-in model-agent runs should forward the default provider key",
  );
  const cleanCommand = readFileSync(join(cleanSuite.suiteDir, "command.txt"), "utf8");
  assert.match(cleanCommand, /export PI_ORACLE_REAL_TEST_PROVIDER='openai'/);
  assert.match(cleanCommand, /export PI_ORACLE_REAL_TEST_MODEL='gpt-6-luna'/);

  const override = runFakeLeaseSuites({
    dir,
    modelAgent: true,
    provider: "google",
    model: "custom-model",
  });
  assert.equal(override.ok, true, "the doctor check should follow the provider override");
  const overrideArgv = readFileSync(override.argvLog, "utf8");
  assert.match(overrideArgv, /--allow-env GEMINI_API_KEY/);
  assert.doesNotMatch(overrideArgv, /--allow-env OPENAI_API_KEY/);
  const overrideCommand = readFileSync(join(override.suite.suiteDir, "command.txt"), "utf8");
  assert.match(overrideCommand, /export PI_ORACLE_REAL_TEST_PROVIDER='google'/);
  assert.match(overrideCommand, /export PI_ORACLE_REAL_TEST_MODEL='custom-model'/);

  const off = runFakeLeaseSuites({ dir, modelAgent: false });
  assert.equal(off.ok, true, "default (non-model-agent) run with a clean stop should stay green");
  const offArgv = readFileSync(off.argvLog, "utf8");
  assert.match(offArgv, /^run /m);
  for (const name of Object.values(config.realSmoke.authEnvByProvider).flat()) {
    assert.ok(
      !offArgv.includes(`--allow-env ${name}`),
      `default real-extension runs must not forward ${name}`,
    );
  }
}

/** @param {string} dir */
function checkStopSecret(dir) {
  // Clean stop (exit 0) that still emits a secret: the aggregate result must
  // fail with the persisted evidence, not just rewrite artifacts on disk.
  process.env["FAKE_STOP_SECRET"] = "1";
  const cleanStopSecret = runFakeLeaseSuites({ dir, modelAgent: false });
  assert.equal(
    cleanStopSecret.ok,
    false,
    "a stop-secret failure must propagate into the overall multi-suite result, not only the persisted artifacts",
  );
  const secretSuite = cleanStopSecret.suite;
  assert.equal(
    secretSuite.ok,
    false,
    "a stop-secret failure must propagate into the suite result object",
  );
  const secretChecks = readAssertions(secretSuite.suiteDir).checks;
  const secretNoSecrets = secretChecks.find((check) => check.id === "no-secrets");
  assert.ok(
    secretNoSecrets && !secretNoSecrets.ok,
    "a clean stop with a secret must still flip the suite's no-secrets assertion",
  );
  const secretLeaseStop = secretChecks.find((check) => check.id === "lease-stop");
  assert.ok(
    secretLeaseStop && secretLeaseStop.ok,
    "a zero-exit stop must still record a passing lease-stop while its evidence fails the secret scan",
  );
}

/** @param {string} name */
function packageScript(name) {
  const { scripts } = readObject(join(repoRoot, "package.json"));
  assert(isRecord(scripts));
  const script = scripts[name];
  assert(typeof script === "string");
  return script;
}

function testSourceSmokeExplicitlyDebugOnly() {
  assert.equal(
    packageScript("smoke:real"),
    "npm run smoke:real:packed",
    "default real smoke should be packed-release proof",
  );
  assert.match(
    packageScript("smoke:real:source"),
    /--mode source/,
    "source real smoke should be explicitly named",
  );
}

function testCanonicalWorkflowConfig() {
  assert.equal(
    config.requiredCrabbox.minVersion,
    "0.26.0",
    "Crabbox baseline should match the documented provider contract",
  );
  assert.equal(
    packageScript("smoke:platform:all"),
    "npm run smoke:platform:doctor && node scripts/platform-smoke.mjs run --target macos,ubuntu",
    "full platform smoke should remain doctor-first and cover all required targets",
  );
  assert.match(
    packageScript("release:check"),
    /npm run verify:oracle && npm run smoke:platform:all/,
    "release check should combine local verification and full platform smoke",
  );
}

function testRealSmokeExpensiveAgentPathsAreOptIn() {
  const source = readFileSync(new URL("../oracle-real-smoke.mjs", import.meta.url), "utf8");
  assert.match(
    source,
    /runPiLoaderStatus/,
    "default real smoke should execute a deterministic command through Pi's extension loader",
  );
  assert.doesNotMatch(
    source,
    /tsx\/cli|runDirectOracleSubmit/,
    "default real smoke must not bypass Pi's loader through checkout tsx",
  );
  assert.match(
    source,
    /const modelAgent = truthy\(env\("PI_ORACLE_REAL_TEST_MODEL_AGENT"\)\);/,
    "real smoke model-agent dispatch must read the env toggle, not default to the expensive path (full dispatch proof lives in the default packed real-smoke assertions)",
  );
  assert.match(
    source,
    /PI_ORACLE_REAL_TEST_NEGATIVE_SYMLINK/,
    "real smoke should expose the optional negative symlink toggle",
  );
  assert.match(
    source,
    /truthy\(env\("PI_ORACLE_REAL_TEST_NEGATIVE_SYMLINK"\)\)/,
    "negative symlink real-agent check should be opt-in",
  );

  // Rendered-command boundary: the model-agent toggle is off by default and
  // only a truthy env value turns it on. (The credential boundary — auth env
  // forwarding only on the opt-in path — is proven at the crabbox transport
  // boundary in testLeaseStopFailureSurfacesAndRescansEvidence.)
  withEnv({ PI_ORACLE_REAL_TEST_MODEL_AGENT: undefined }, () => {
    const off = buildRealExtensionCommand("ubuntu", {});
    assert.match(
      off,
      /export PI_ORACLE_REAL_TEST_MODEL_AGENT=''/,
      "default real smoke must render the model-agent toggle off",
    );
    process.env["PI_ORACLE_REAL_TEST_MODEL_AGENT"] = "1";
    const on = buildRealExtensionCommand("ubuntu", {});
    assert.match(
      on,
      /export PI_ORACLE_REAL_TEST_MODEL_AGENT='1'/,
      "opt-in model-agent real smoke should render the toggle on",
    );
  });
}

function testDoctorStrictOkAndAnthropicOAuth() {
  if (process.platform === "win32") {
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "pi-oracle-doctor-strict-"));
  try {
    const crabbox = join(dir, "crabbox");
    writeFileSync(
      crabbox,
      `#!/bin/sh
case "$1" in
  --version) echo 0.84.0 ;;
  providers) echo local-container ;;
  doctor) echo '{"ok":"false"}' ;;
  run) echo tools-ok ;;
  *) exit 9 ;;
esac
`,
      { mode: 0o700 },
    );
    writeFileSync(join(dir, "docker"), "#!/bin/sh\necho stub-docker\n", { mode: 0o700 });
    const envWithOAuth = { ...process.env };
    delete envWithOAuth["ANTHROPIC_API_KEY"];
    envWithOAuth["ANTHROPIC_OAUTH_TOKEN"] = "oauth-placeholder";
    envWithOAuth["PI_ORACLE_REAL_TEST_MODEL_AGENT"] = "1";
    envWithOAuth["PI_ORACLE_REAL_TEST_PROVIDER"] = "anthropic";
    envWithOAuth["PI_ORACLE_SMOKE_CRABBOX"] = crabbox;
    envWithOAuth["PATH"] = `${dir}:${String(process.env["PATH"])}`;
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
      import config from "./platform-smoke.config.mjs";
      import { runDoctor } from "./scripts/platform-smoke/doctor.mjs";
      await runDoctor({ ...config, requiredTargets: ["ubuntu"], artifactRoot: process.argv[1] });
    `,
        join(dir, "artifacts"),
      ],
      {
        cwd: repoRoot,
        encoding: "utf8",
        env: envWithOAuth,
      },
    );
    assert.ifError(result.error);
    assert.equal(result.status, 1, "string ok:'false' must fail doctor");
    assert.match(result.stderr, /could not parse local-container Crabbox doctor JSON/);
    assert.match(
      result.stdout,
      /ANTHROPIC_OAUTH_TOKEN = \(present, redacted\)/,
      "doctor must accept ANTHROPIC_OAUTH_TOKEN without ANTHROPIC_API_KEY",
    );
    assert.doesNotMatch(result.stderr, /ANTHROPIC_API_KEY.*missing/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function testCrabboxTimeoutReturnsNonZeroEvenWhenSigtermTrapped() {
  if (process.platform === "win32") {
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "pi-oracle-timeout-invariants-"));
  try {
    const crabbox = join(dir, "crabbox");
    writeFileSync(
      crabbox,
      `#!/bin/sh
trap 'exit 0' TERM
sleep 10
`,
      { mode: 0o700 },
    );
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
      import assert from "node:assert/strict";
      import { execCrabbox } from "./scripts/platform-smoke/crabbox-runner.mjs";
      const res = await execCrabbox(["run"], { timeout: 150 });
      assert.equal(res.timedOut, true, "timed out run must report timedOut=true");
      assert.equal(res.code, 124, "timed out run must exit 124 even if SIGTERM is trapped with 0");
    `,
      ],
      {
        cwd: repoRoot,
        encoding: "utf8",
        env: { ...process.env, PI_ORACLE_SMOKE_CRABBOX: crabbox },
      },
    );
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

testHelpTextIncludesTargetsAndExamples();
testTargetSelection();
testEmptyTargetSelectionRejected();
testTargetToolProbeReportsCrabboxFailure();
testPackedInstallCommandRendering();
testRealExtensionPackedInstallRendering();
testDockerfilePinsAndConfigConsistency();
testManifestFailure();
testTargetBaseArgsEnvOverrides();
testLeaseStopFailureSurfacesAndRescansEvidence();
testSourceSmokeExplicitlyDebugOnly();
testCanonicalWorkflowConfig();
testRealSmokeExpensiveAgentPathsAreOptIn();
testDoctorStrictOkAndAnthropicOAuth();
testCrabboxTimeoutReturnsNonZeroEvenWhenSigtermTrapped();
withEnv(
  {
    PI_ORACLE_REAL_TEST_PROVIDER: "openrouter",
    PI_ORACLE_REAL_TEST_MODEL_AGENT: "0",
    PI_HOST_CLI: "/nonexistent/pi",
  },
  () => {
    for (const command of ["doctor", "run"]) {
      const result = runNode(["scripts/oracle-real-smoke.mjs", command, "--mode", "source"]);
      assert.equal(result.status, 1, `${command}: expected OpenRouter rejection`);
      assert.match(result.stderr, /OpenRouter is unsupported by pi-oracle repository policy/);
    }
  },
);
console.log("platform-smoke invariant checks passed");

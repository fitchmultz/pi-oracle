/**
 * Cross-platform smoke suites for pi-oracle.
 * The suites prove the package builds, packs, installs, loads, and runs through pi's package path.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

/** @import { SmokeOptions, TargetConfig, ReleaseCandidate } from "../../platform-smoke.config.mjs" */
/** @import { Check } from "./assertions.mjs" */
/** @import { CrabboxResult } from "./crabbox-runner.mjs" */
import { readAssertions, runAssertions } from "./assertions.mjs";
import {
  readObject,
  stringList,
  createSuiteDir,
  scanArtifacts,
  scanForSecrets,
  writeCommand,
  writeExitCode,
  writeManifest,
  writeSummary,
} from "./artifacts.mjs";
import { nonempty, runOnLease, stopLease, warmupLease } from "./crabbox-runner.mjs";
import {
  authEnvNamesForProvider,
  resolveSmokeModel,
  resolveSmokeProvider,
  truthyEnv,
} from "./provider-policy.mjs";

function makeRunId() {
  return `run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/** @param {string} targetName */
function platformForTarget(targetName) {
  if (targetName === "macos") {
    return "darwin";
  }
  return "linux";
}

/**
 * @param {string} text
 * @param {string} name
 */
function section(text, name) {
  const start = `--- ${name} START ---`;
  const end = `--- ${name} END ---`;
  const startIndex = text.indexOf(start);
  if (startIndex === -1) {
    return "";
  }
  const contentStart = startIndex + start.length;
  const endIndex = text.indexOf(end, contentStart);
  const raw = endIndex === -1 ? text.slice(contentStart) : text.slice(contentStart, endIndex);
  return raw.replace(/^\r?\n/, "").replace(/\r?\n$/, "");
}

/**
 * @param {string} text
 * @param {string} name
 */
function markerValue(text, name) {
  return text.match(new RegExp(`^${name}=(.*)$`, "m"))?.[1]?.trim() ?? "";
}

/**
 * @param {string} suiteDir
 * @param {string} stdout
 */
function writeExtracts(suiteDir, stdout) {
  writeFileSync(
    resolve(suiteDir, "packed-tarball.txt"),
    `${markerValue(stdout, "PLATFORM_PACKED_TARBALL")}\n`,
  );
  writeFileSync(
    resolve(suiteDir, "packed-node-install.stdout.txt"),
    section(stdout, "PACKED_NODE_INSTALL_STDOUT"),
  );
  writeFileSync(
    resolve(suiteDir, "packed-node-install.stderr.txt"),
    section(stdout, "PACKED_NODE_INSTALL_STDERR"),
  );
  writeFileSync(resolve(suiteDir, "pi-install.stdout.txt"), section(stdout, "PI_INSTALL_STDOUT"));
  writeFileSync(resolve(suiteDir, "pi-install.stderr.txt"), section(stdout, "PI_INSTALL_STDERR"));
  writeFileSync(resolve(suiteDir, "pi-list.stdout.txt"), section(stdout, "PI_LIST_STDOUT"));
  writeFileSync(resolve(suiteDir, "pi-list.stderr.txt"), section(stdout, "PI_LIST_STDERR"));
}

/**
 * @param {string} name
 * @param {string} command
 */
function posixSection(name, command) {
  return [`echo "--- ${name} START ---"`, command, `echo "--- ${name} END ---"`];
}

/** @param {SmokeOptions} [config] */
function realSmokeAllowedEnvNames(config = {}) {
  const provider = resolveSmokeProvider(config);
  const authNames = truthyEnv(process.env["PI_ORACLE_REAL_TEST_MODEL_AGENT"])
    ? authEnvNamesForProvider(provider, config)
    : [];
  return [
    "PI_ORACLE_REAL_TEST_PROVIDER",
    "PI_ORACLE_REAL_TEST_MODEL",
    "PI_ORACLE_REAL_TEST_MODEL_AGENT",
    "PI_ORACLE_REAL_TEST_TIMEOUT_MS",
    ...authNames,
  ];
}

/** @param {string | number} value */
function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

/** @param {SmokeOptions} [config] */
export function buildRealExtensionCommand(_targetName = "ubuntu", config = {}) {
  const provider = resolveSmokeProvider(config);
  const model = resolveSmokeModel(config);
  const useModelAgent = truthyEnv(process.env["PI_ORACLE_REAL_TEST_MODEL_AGENT"]);
  return [
    "set -euo pipefail",
    `export PI_ORACLE_REAL_TEST_PROVIDER=${shellQuote(provider)}`,
    `export PI_ORACLE_REAL_TEST_MODEL=${shellQuote(model)}`,
    `export PI_ORACLE_REAL_TEST_MODEL_AGENT=${shellQuote(useModelAgent ? "1" : "")}`,
    ...(config.releaseCandidate
      ? [
          `export PI_ORACLE_RELEASE_TARBALL="$PWD"/${shellQuote(config.releaseCandidate.path)}`,
          `export PI_ORACLE_RELEASE_SHA256=${shellQuote(config.releaseCandidate.sha256)}`,
        ]
      : []),
    "if [ ! -d node_modules ]; then npm ci --ignore-scripts; fi \\",
    "  && npm run smoke:real:doctor \\",
    "  && npm run smoke:real:packed",
  ].join("\n");
}

/**
 * @param {string} [targetName]
 * @param {string} [packageName]
 * @param {number} [nodeValidationMajor]
 * @param {ReleaseCandidate} [releaseCandidate]
 */
export function buildPlatformBuildCommand(
  targetName = "ubuntu",
  packageName = "pi-oracle",
  nodeValidationMajor = 26,
  releaseCandidate,
) {
  const lines = [];
  lines.push("set -o pipefail");
  if (targetName === "macos") {
    lines.push(
      'if [ -d "$HOME/.local/share/mise/installs/node/26/bin" ]; then export PATH="$HOME/.local/share/mise/installs/node/26/bin:$PATH"; fi',
    );
  }
  lines.push(
    'echo "Starting pi-oracle platform-build in $(pwd) at $(date -u +%Y-%m-%dT%H:%M:%SZ)"',
  );
  lines.push('SOURCE_ROOT="$(pwd)"');
  lines.push('RUN_ROOT_ABS=""');
  lines.push("cleanup() {");
  lines.push("  cleanup_rc=$?");
  lines.push("  trap - EXIT INT TERM");
  lines.push('  if [ -n "$RUN_ROOT_ABS" ] && [ -d "$RUN_ROOT_ABS" ]; then');
  lines.push('    rm -rf -- "$RUN_ROOT_ABS"');
  lines.push("  fi");
  lines.push('  return "$cleanup_rc"');
  lines.push("}");
  lines.push("trap cleanup EXIT");
  lines.push("trap 'cleanup; exit 130' INT");
  lines.push("trap 'cleanup; exit 143' TERM");
  lines.push(
    'mkdir -p -- "$SOURCE_ROOT/.platform-smoke-runs" || { echo "failed to create .platform-smoke-runs" >&2; exit 1; }',
  );
  lines.push(
    'RUN_ROOT_ABS=$(mktemp -d "$SOURCE_ROOT/.platform-smoke-runs/platform-build.XXXXXXXXXX") || { echo "failed to create platform-build temp dir" >&2; exit 1; }',
  );
  lines.push('RUN_ROOT=".platform-smoke-runs/$(basename -- "$RUN_ROOT_ABS")"');
  lines.push('PACK_DIR="$RUN_ROOT_ABS/pack"');
  lines.push('PI_PROJECT="$RUN_ROOT_ABS/pi-project"');
  lines.push('PI_AGENT_DIR="$RUN_ROOT_ABS/pi-agent"');
  lines.push(
    'mkdir -p -- "$PACK_DIR" "$PI_PROJECT" "$PI_AGENT_DIR" || { echo "failed to create platform-build subdirectories" >&2; exit 1; }',
  );
  lines.push('echo "PLATFORM_RUN_ROOT=$RUN_ROOT"');
  lines.push('echo "PLATFORM_PI_PROJECT=$PI_PROJECT"');
  lines.push('echo "PLATFORM_PI_AGENT_DIR=$PI_AGENT_DIR"');
  lines.push("");
  lines.push("NODE_VERSION=$(node --version)");
  lines.push("NODE_MAJOR=${NODE_VERSION#v}");
  lines.push("NODE_MAJOR=${NODE_MAJOR%%.*}");
  lines.push('echo "PLATFORM_NODE_VERSION=$NODE_VERSION"');
  lines.push(
    `if [ "$NODE_MAJOR" -ge ${nodeValidationMajor} ]; then NODE_VERSION_EXIT=0; else NODE_VERSION_EXIT=1; fi`,
  );
  lines.push('echo "PLATFORM_NODE_VERSION_EXIT=$NODE_VERSION_EXIT"');
  lines.push("");
  lines.push('echo "=== npm ci ==="');
  lines.push("npm ci --ignore-scripts");
  lines.push("CI_EXIT=$?");
  lines.push('echo "PLATFORM_NPM_CI_EXIT=$CI_EXIT"');
  lines.push("");
  lines.push('echo "=== platform dependencies ==="');
  lines.push("DEPS_EXIT=0");
  lines.push('AGENT_BROWSER_BIN="$PWD/node_modules/.bin/agent-browser"');
  lines.push(
    'if [ -x "$AGENT_BROWSER_BIN" ] && "$AGENT_BROWSER_BIN" --version >/dev/null 2>&1; then AGENT_BROWSER_INSTALL_EXIT=0; else echo "bundled agent-browser unavailable after npm ci" >&2; AGENT_BROWSER_INSTALL_EXIT=1; fi',
  );
  lines.push('if [ "$AGENT_BROWSER_INSTALL_EXIT" -ne 0 ]; then DEPS_EXIT=1; fi');
  lines.push('echo "PLATFORM_AGENT_BROWSER_INSTALL_EXIT=$AGENT_BROWSER_INSTALL_EXIT"');
  lines.push('echo "PLATFORM_DEPS_EXIT=$DEPS_EXIT"');
  lines.push('if [ -x "$AGENT_BROWSER_BIN" ]; then echo "$AGENT_BROWSER_BIN"; fi');
  lines.push("");
  lines.push('echo "=== platform verification ==="');
  lines.push("env -u PI_ORACLE_AGENT_BROWSER_BIN npm run verify:oracle:platform");
  lines.push("TEST_EXIT=$?");
  lines.push('echo "PLATFORM_NPM_TEST_EXIT=$TEST_EXIT"');
  lines.push("");
  lines.push('echo "=== npm pack ==="');
  if (releaseCandidate) {
    lines.push(`CANDIDATE="$SOURCE_ROOT"/${shellQuote(releaseCandidate.path)}`);
    lines.push(
      'CANDIDATE_SHA256=$(node -e \'const {createHash}=require("node:crypto");const {readFileSync}=require("node:fs");console.log(createHash("sha256").update(readFileSync(process.argv[1])).digest("hex"))\' "$CANDIDATE")',
    );
    lines.push('echo "PLATFORM_CANDIDATE_SHA256=$CANDIDATE_SHA256"');
    lines.push(
      `if [ "$CANDIDATE_SHA256" = ${shellQuote(releaseCandidate.sha256)} ]; then cp "$CANDIDATE" "$PACK_DIR/release-candidate.tgz" || exit 1; PACK_TARBALL=release-candidate.tgz; PACK_EXIT=0; else echo "Retained release candidate checksum changed" >&2; exit 1; fi`,
    );
    lines.push('echo "PLATFORM_NPM_PACK_EXIT=$PACK_EXIT"');
  } else {
    lines.push(
      'npm run build:worker >"$PACK_DIR/build-worker.stdout.txt" 2>"$PACK_DIR/build-worker.stderr.txt"',
    );
    lines.push("BUILD_WORKER_EXIT=$?");
    lines.push('cat "$PACK_DIR/build-worker.stderr.txt" >&2');
    lines.push(
      'if [ "$BUILD_WORKER_EXIT" -eq 0 ]; then PACK_TARBALL=$(npm pack --ignore-scripts --silent --pack-destination "$PACK_DIR" 2>"$PACK_DIR/npm-pack.stderr.txt" | awk \'NF { last = $0 } END { print last }\'); PACK_EXIT=$?; else PACK_TARBALL=""; PACK_EXIT=$BUILD_WORKER_EXIT; fi',
    );
    lines.push('cat "$PACK_DIR/npm-pack.stderr.txt" >&2 2>/dev/null || true');
    lines.push(
      'if [ "$PACK_EXIT" -eq 0 ] && { [ -z "$PACK_TARBALL" ] || [ ! -f "$PACK_DIR/$PACK_TARBALL" ]; }; then echo "npm pack did not produce a tarball in $PACK_DIR" >&2; PACK_EXIT=1; fi',
    );
    lines.push('echo "PLATFORM_NPM_PACK_EXIT=$PACK_EXIT"');
  }
  lines.push('echo "PLATFORM_PACKED_TARBALL=$PACK_TARBALL"');
  lines.push('printf "%s\\n" "$PACK_TARBALL" > "$PACK_DIR/packed-tarball.txt"');
  lines.push("");
  lines.push('echo "=== pi install packed package ==="');
  lines.push('PI_CLI="$(pwd)/node_modules/.bin/pi"');
  lines.push('if [ ! -x "$PI_CLI" ]; then PI_CLI="$(command -v pi || true)"; fi');
  lines.push('echo "PLATFORM_PI_CLI=$PI_CLI"');
  lines.push(
    'if [ "$PACK_EXIT" -eq 0 ] && [ -n "$PACK_TARBALL" ] && [ -n "$PI_CLI" ] && [ -f "$PACK_DIR/$PACK_TARBALL" ]; then (cd "$PI_PROJECT" && npm init -y >"$PACK_DIR/packed-node-install.stdout.txt" 2>"$PACK_DIR/packed-node-install.stderr.txt" && npm install --ignore-scripts --no-save "$PACK_DIR/$PACK_TARBALL" >>"$PACK_DIR/packed-node-install.stdout.txt" 2>>"$PACK_DIR/packed-node-install.stderr.txt"); PACKED_NODE_INSTALL_EXIT=$?; else echo "missing pi cli or tarball" >"$PACK_DIR/packed-node-install.stderr.txt"; PACKED_NODE_INSTALL_EXIT=1; fi',
  );
  lines.push('echo "PLATFORM_PACKED_NODE_INSTALL_EXIT=$PACKED_NODE_INSTALL_EXIT"');
  lines.push(
    ...posixSection(
      "PACKED_NODE_INSTALL_STDOUT",
      'cat "$PACK_DIR/packed-node-install.stdout.txt" 2>/dev/null || true',
    ),
  );
  lines.push(
    ...posixSection(
      "PACKED_NODE_INSTALL_STDERR",
      'cat "$PACK_DIR/packed-node-install.stderr.txt" 2>/dev/null || true',
    ),
  );
  lines.push(
    `if [ "$PACKED_NODE_INSTALL_EXIT" -eq 0 ] && [ -n "$PI_CLI" ]; then (cd "$PI_PROJECT" && env -u PI_ORACLE_DATA_DIR -u PI_ORACLE_JOBS_DIR PI_CODING_AGENT_DIR="$PI_AGENT_DIR" PI_OFFLINE=1 "$PI_CLI" install -l ./node_modules/${packageName} --approve >"$PACK_DIR/pi-install.stdout.txt" 2>"$PACK_DIR/pi-install.stderr.txt"); PI_INSTALL_EXIT=$?; else echo "packed npm install failed or missing pi cli" >"$PACK_DIR/pi-install.stderr.txt"; PI_INSTALL_EXIT=1; fi`,
  );
  lines.push('echo "PLATFORM_PI_INSTALL_EXIT=$PI_INSTALL_EXIT"');
  lines.push(
    ...posixSection(
      "PI_INSTALL_STDOUT",
      'cat "$PACK_DIR/pi-install.stdout.txt" 2>/dev/null || true',
    ),
  );
  lines.push(
    ...posixSection(
      "PI_INSTALL_STDERR",
      'cat "$PACK_DIR/pi-install.stderr.txt" 2>/dev/null || true',
    ),
  );
  lines.push("");
  lines.push('echo "=== pi list ==="');
  lines.push(
    'if [ -n "$PI_CLI" ]; then (cd "$PI_PROJECT" && env -u PI_ORACLE_DATA_DIR -u PI_ORACLE_JOBS_DIR PI_CODING_AGENT_DIR="$PI_AGENT_DIR" PI_OFFLINE=1 "$PI_CLI" list --approve >"$PACK_DIR/pi-list.stdout.txt" 2>"$PACK_DIR/pi-list.stderr.txt"); PI_LIST_EXIT=$?; else echo "missing pi cli" >"$PACK_DIR/pi-list.stderr.txt"; PI_LIST_EXIT=1; fi',
  );
  lines.push('echo "PLATFORM_PI_LIST_EXIT=$PI_LIST_EXIT"');
  lines.push(
    ...posixSection("PI_LIST_STDOUT", 'cat "$PACK_DIR/pi-list.stdout.txt" 2>/dev/null || true'),
  );
  lines.push(
    ...posixSection("PI_LIST_STDERR", 'cat "$PACK_DIR/pi-list.stderr.txt" 2>/dev/null || true'),
  );
  lines.push("");
  lines.push(
    'echo "node=$NODE_VERSION_EXIT ci=$CI_EXIT deps=$DEPS_EXIT test=$TEST_EXIT pack=$PACK_EXIT packedNodeInstall=$PACKED_NODE_INSTALL_EXIT install=$PI_INSTALL_EXIT list=$PI_LIST_EXIT"',
  );
  lines.push(
    'if [ "$NODE_VERSION_EXIT" -ne 0 ] || [ "$CI_EXIT" -ne 0 ] || [ "$DEPS_EXIT" -ne 0 ] || [ "$TEST_EXIT" -ne 0 ] || [ "$PACK_EXIT" -ne 0 ] || [ "$PACKED_NODE_INSTALL_EXIT" -ne 0 ] || [ "$PI_INSTALL_EXIT" -ne 0 ] || [ "$PI_LIST_EXIT" -ne 0 ]; then',
  );
  lines.push(
    '  echo "PLATFORM_BUILD_FAILED: node=$NODE_VERSION_EXIT ci=$CI_EXIT deps=$DEPS_EXIT test=$TEST_EXIT pack=$PACK_EXIT packedNodeInstall=$PACKED_NODE_INSTALL_EXIT install=$PI_INSTALL_EXIT list=$PI_LIST_EXIT" >&2',
  );
  lines.push("  exit 1");
  lines.push("fi");
  lines.push('echo "PLATFORM_BUILD_OK"');
  return lines.join("\n");
}

/**
 * @param {TargetConfig} config
 * @param {string} targetName
 * @param {string} suiteName
 */
function prepareSuite(config, targetName, suiteName) {
  if (!["macos", "ubuntu"].includes(targetName)) {
    throw new Error(`unknown target: ${targetName}`);
  }
  if (!["platform-build", "real-extension"].includes(suiteName)) {
    throw new Error(`unknown suite: ${suiteName}`);
  }
  const runId = makeRunId();
  const suiteDir = createSuiteDir(config.artifactRoot, runId, targetName, suiteName);
  const slug = `${config.packageName ?? "pi-oracle"}-${targetName}`;
  writeFileSync(
    resolve(suiteDir, "target.json"),
    JSON.stringify(
      {
        targetName,
        platform: platformForTarget(targetName),
        slug,
        runId,
        writtenAt: new Date().toISOString(),
      },
      null,
      2,
    ),
  );
  writeFileSync(
    resolve(suiteDir, "suite.json"),
    JSON.stringify({ suiteName, writtenAt: new Date().toISOString() }, null, 2),
  );

  const command =
    suiteName === "platform-build"
      ? buildPlatformBuildCommand(
          targetName,
          config.packageName ?? "pi-oracle",
          config.nodeValidationMajor ?? 26,
          config.releaseCandidate,
        )
      : buildRealExtensionCommand(targetName, config);
  writeCommand(suiteDir, command);
  return { suiteDir, slug, command };
}

/**
 * @param {TargetConfig} config
 * @param {string} targetName
 * @param {string} suiteName
 * @param {{leaseId: string, sync?: boolean}} [leaseSession]
 */
export async function runTargetSuite(config, targetName, suiteName, leaseSession) {
  const { suiteDir, slug, command } = prepareSuite(config, targetName, suiteName);
  let leaseId;
  if (leaseSession) {
    leaseId = leaseSession.leaseId;
  } else {
    console.log(`  warmup ${targetName}...`);
    const warmup = await warmupLease(config, targetName, slug);
    if (!warmup.ok) {
      return failTransportSuite(suiteDir, targetName, suiteName, warmup, "warmup");
    }
    leaseId = warmup.leaseId;
  }

  /** @type {CrabboxResult | undefined} */
  let result;
  let elapsedMs = 0;
  /** @type {CrabboxResult | undefined} */
  let stopResult;
  try {
    const startedAt = Date.now();
    console.log(`  executing ${suiteName} on ${targetName}...`);
    result = await runOnLease(config, targetName, leaseId, command, {
      timeout: 900_000,
      sync: leaseSession?.sync,
      allowEnvNames: suiteName === "real-extension" ? realSmokeAllowedEnvNames(config) : undefined,
    });
    elapsedMs = Date.now() - startedAt;

    writeFileSync(resolve(suiteDir, "crabbox.stdout.txt"), result.stdout);
    writeFileSync(resolve(suiteDir, "crabbox.stderr.txt"), result.stderr);
    writeFileSync(
      resolve(suiteDir, "crabbox.timing.json"),
      JSON.stringify(
        {
          startedAt: new Date(startedAt).toISOString(),
          elapsedMs,
          code: result.code,
          signal: result.signal,
          timedOut: result.timedOut,
        },
        null,
        2,
      ),
    );
    writeExitCode(suiteDir, result.code, result.signal);
    if (suiteName === "platform-build") {
      writeExtracts(suiteDir, result.stdout);
    }
  } finally {
    if (!leaseSession) {
      stopResult = await stopLease(config, targetName, leaseId);
      try {
        writeStopArtifacts(suiteDir, stopResult);
      } catch {
        // Preserve any primary suite failure if stop artifacts cannot be written.
      }
    }
  }

  const violations = [
    ...scanForSecrets(`${result.stdout}\n${result.stderr}`),
    ...scanArtifacts(suiteDir).map((finding) => `${finding.file}: ${finding.violation}`),
  ];
  if (violations.length > 0) {
    writeFileSync(
      resolve(suiteDir, "redaction-violations.json"),
      JSON.stringify(violations, null, 2),
    );
  }

  const { checks, expectedFiles } = suiteChecks(config, suiteName, result, command, violations);
  if (stopResult) {
    const { code, timedOut } = stopResult;
    checks.push({
      id: "lease-stop",
      fn: () => !timedOut && code === 0,
      error: timedOut ? "stop timed out" : `stop exit ${code}`,
    });
    expectedFiles.push(
      "crabbox.stop.stdout.txt",
      "crabbox.stop.stderr.txt",
      "crabbox.stop.exit-code.txt",
    );
  }
  const assertions = finalizeSuiteArtifacts(
    suiteDir,
    checks,
    {
      target: targetName,
      suite: suiteName,
      exitCode: result.code,
      signal: result.signal,
      timedOut: result.timedOut,
      elapsedMs,
    },
    expectedFiles,
  );
  console.log(
    `  ${assertions.ok ? "PASS" : "FAIL"} ${suiteName} on ${targetName} (${elapsedMs}ms)`,
  );
  return { ok: assertions.ok, suiteDir, assertions };
}

/**
 * @param {TargetConfig} config
 * @param {string} suiteName
 * @param {CrabboxResult} result
 * @param {string} command
 * @param {string[]} violations
 */
function suiteChecks(config, suiteName, result, command, violations) {
  const { stdout } = result;
  const { releaseCandidate } = config;
  const packageName = config.packageName ?? "pi-oracle";
  /** @type {Check[]} */
  let checks;
  let expectedFiles;
  if (suiteName === "platform-build") {
    const listOutput = section(stdout, "PI_LIST_STDOUT");
    const escapedPackageName = packageName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const packageInstallPattern = new RegExp(`node_modules[\\\\/]${escapedPackageName}`);
    const nodeMajor = Number(stdout.match(/PLATFORM_NODE_VERSION=v?(\d+)\./)?.[1] ?? 0);
    checks = [
      {
        id: "build-exit-zero",
        fn: () => !result.timedOut && result.code === 0,
        error: result.timedOut ? "command timed out" : `exit ${result.code}`,
      },
      { id: "build-marker", fn: () => stdout.includes("PLATFORM_BUILD_OK") },
      { id: "node-version", fn: () => nodeMajor >= (config.nodeValidationMajor ?? 26) },
      { id: "npm-ci", fn: () => /PLATFORM_NPM_CI_EXIT=0/.test(stdout) },
      { id: "platform-dependencies", fn: () => /PLATFORM_DEPS_EXIT=0/.test(stdout) },
      { id: "platform-verification", fn: () => /PLATFORM_NPM_TEST_EXIT=0/.test(stdout) },
      {
        id: "npm-pack",
        fn: () =>
          /PLATFORM_NPM_PACK_EXIT=0/.test(stdout) && /PLATFORM_PACKED_TARBALL=\S+/.test(stdout),
      },
      ...(releaseCandidate
        ? [
            {
              id: "release-candidate-sha256",
              fn: () =>
                markerValue(stdout, "PLATFORM_CANDIDATE_SHA256") === releaseCandidate.sha256,
            },
          ]
        : []),
      { id: "packed-node-install", fn: () => /PLATFORM_PACKED_NODE_INSTALL_EXIT=0/.test(stdout) },
      { id: "pi-install", fn: () => /PLATFORM_PI_INSTALL_EXIT=0/.test(stdout) },
      {
        id: "pi-list",
        fn: () =>
          /PLATFORM_PI_LIST_EXIT=0/.test(stdout) &&
          listOutput.includes(packageName) &&
          packageInstallPattern.test(listOutput),
      },
      {
        id: "no-source-extension-path",
        fn: () => !/\bpi\s+(?:-e|--extension)\s+\./.test(command),
        error:
          "platform-build must execute through the packed install path, not a source extension",
      },
      { id: "no-secrets", fn: () => violations.length === 0, error: "redaction violations found" },
    ];
    expectedFiles = [
      "summary.json",
      "target.json",
      "suite.json",
      "command.txt",
      "exit-code.txt",
      "crabbox.stdout.txt",
      "crabbox.stderr.txt",
      "crabbox.timing.json",
      "packed-tarball.txt",
      "packed-node-install.stdout.txt",
      "packed-node-install.stderr.txt",
      "pi-install.stdout.txt",
      "pi-install.stderr.txt",
      "pi-list.stdout.txt",
      "pi-list.stderr.txt",
      "assertions.json",
    ];
  } else {
    const provider = resolveSmokeProvider(config);
    checks = [
      {
        id: "real-smoke-exit-zero",
        fn: () => !result.timedOut && result.code === 0,
        error: result.timedOut ? "command timed out" : `exit ${result.code}`,
      },
      {
        id: "real-smoke-doctor",
        fn: () =>
          stdout.includes("Oracle real smoke doctor") && stdout.includes(`provider: ${provider}`),
      },
      { id: "real-smoke-marker", fn: () => stdout.includes("Oracle real smoke passed:") },
      {
        id: "real-smoke-packed-install",
        fn: () =>
          stdout.includes("mode=packed") && stdout.includes("extension=./node_modules/pi-oracle"),
      },
      ...(releaseCandidate
        ? [
            {
              id: "release-candidate-sha256",
              fn: () =>
                markerValue(stdout, "ORACLE_RELEASE_CANDIDATE_SHA256") === releaseCandidate.sha256,
            },
          ]
        : []),
      {
        id: "real-smoke-no-source-extension",
        fn: () =>
          !command.includes("extensions/oracle/index.ts") &&
          !/\bpi\s+(?:-e|--extension)\s+extensions\/oracle/.test(command),
      },
      { id: "no-secrets", fn: () => violations.length === 0, error: "redaction violations found" },
    ];
    expectedFiles = [
      "summary.json",
      "target.json",
      "suite.json",
      "command.txt",
      "exit-code.txt",
      "crabbox.stdout.txt",
      "crabbox.stderr.txt",
      "crabbox.timing.json",
      "assertions.json",
    ];
  }
  return { checks, expectedFiles };
}

/**
 * @param {TargetConfig} config
 * @param {string} targetName
 * @param {string[]} suiteNames
 */
export async function runTargetSuites(config, targetName, suiteNames) {
  const slug = `${config.packageName ?? "pi-oracle"}-${targetName}`;
  console.log(`  warmup ${targetName}...`);
  const warmup = await warmupLease(config, targetName, slug);
  if (!warmup.ok) {
    const result = createWarmupFailureResult(
      config,
      targetName,
      suiteNames[0] ?? "platform-build",
      warmup,
    );
    return { ok: false, results: [result] };
  }

  const results = [];
  let sync = true;
  let stopResult;
  try {
    for (const suiteName of suiteNames) {
      const result = await runTargetSuite(config, targetName, suiteName, { ...warmup, sync });
      results.push(result);
      sync = false;
      if (!result.ok) {
        break;
      }
    }
  } finally {
    stopResult = await stopLease(config, targetName, warmup.leaseId);
    for (const result of results) {
      const stopAssertions = recordStopResultOnSuite(result.suiteDir, stopResult);
      result.ok = result.ok && stopAssertions.ok;
      result.assertions = stopAssertions;
    }
  }
  if (stopResult.timedOut || stopResult.code !== 0) {
    results.push(createStopFailureResult(config, targetName, warmup.leaseId, stopResult));
  }
  return { ok: results.every((result) => result.ok), results };
}

/**
 * @param {string} suiteDir
 * @param {CrabboxResult} stopResult
 */
function writeStopArtifacts(suiteDir, stopResult) {
  writeFileSync(resolve(suiteDir, "crabbox.stop.stdout.txt"), stopResult.stdout);
  writeFileSync(resolve(suiteDir, "crabbox.stop.stderr.txt"), stopResult.stderr);
  writeFileSync(
    resolve(suiteDir, "crabbox.stop.exit-code.txt"),
    `code=${stopResult.code}\nsignal=${stopResult.signal ?? "none"}\n`,
  );
}

/**
 * @param {string} suiteDir
 * @param {CrabboxResult} stopResult
 */
function recordStopResultOnSuite(suiteDir, stopResult) {
  writeStopArtifacts(suiteDir, stopResult);
  // Stop output is appended after the suite ran; rescan the final evidence so
  // secrets in stop stdout/stderr cannot slip past the no-secrets gate.
  const violationsPath = resolve(suiteDir, "redaction-violations.json");
  const stopViolations = [
    ...scanForSecrets(stopResult.stdout).map(
      (violation) => `crabbox.stop.stdout.txt: ${violation}`,
    ),
    ...scanForSecrets(stopResult.stderr).map(
      (violation) => `crabbox.stop.stderr.txt: ${violation}`,
    ),
  ];
  if (stopViolations.length > 0) {
    const previousViolations = existsSync(violationsPath)
      ? stringList(JSON.parse(readFileSync(violationsPath, "utf8")))
      : [];
    writeFileSync(
      violationsPath,
      JSON.stringify([...new Set([...previousViolations, ...stopViolations])], null, 2),
    );
  }
  const assertionsPath = resolve(suiteDir, "assertions.json");
  const summaryPath = resolve(suiteDir, "summary.json");
  const manifestPath = resolve(suiteDir, "artifact-manifest.json");
  const assertions = readAssertions(suiteDir);
  const summary = readObject(summaryPath);
  const stopOk = !stopResult.timedOut && stopResult.code === 0;
  const stopCheck = {
    id: "lease-stop",
    ok: stopOk,
    ...(stopOk
      ? {}
      : { error: stopResult.timedOut ? "stop timed out" : `stop exit ${stopResult.code}` }),
  };
  const checks = assertions.checks.filter((check) => check.id !== "lease-stop");
  if (stopViolations.length > 0) {
    const noSecretsIndex = checks.findIndex((check) => check.id === "no-secrets");
    const failingNoSecrets = { id: "no-secrets", ok: false, error: "redaction violations found" };
    if (noSecretsIndex === -1) {
      checks.push(failingNoSecrets);
    } else {
      checks[noSecretsIndex] = failingNoSecrets;
    }
  }
  assertions.checks = [...checks, stopCheck];
  assertions.ok = assertions.checks.every((check) => check.ok);
  writeFileSync(
    assertionsPath,
    JSON.stringify({ ...assertions, writtenAt: new Date().toISOString() }, null, 2),
  );
  if (!assertions.ok) {
    const failed = assertions.checks.filter((check) => !check.ok);
    writeFileSync(
      resolve(suiteDir, "failures.md"),
      `# Assertion Failures\n\n${failed.map((check) => `- **${check.id}**: ${check.error ?? "failed"}`).join("\n")}\n\nTotal: ${failed.length} failure(s)\n`,
    );
  }
  writeSummary(suiteDir, { ...summary, ok: Boolean(summary["ok"]) && assertions.ok });
  const previousManifest = readObject(manifestPath);
  const expected = [
    ...new Set([
      ...stringList(previousManifest["expected"] ?? []),
      "crabbox.stop.stdout.txt",
      "crabbox.stop.stderr.txt",
      "crabbox.stop.exit-code.txt",
      "artifact-manifest.json",
    ]),
  ];
  writeManifest(suiteDir, expected);
  return assertions;
}

/**
 * @param {string} suiteDir
 * @param {Check[]} checks
 * @param {object} summary
 * @param {string[]} expectedFiles
 */
function finalizeSuiteArtifacts(suiteDir, checks, summary, expectedFiles) {
  let assertions = runAssertions(suiteDir, checks);
  writeSummary(suiteDir, { ...summary, ok: assertions.ok });
  const manifest = writeManifest(
    suiteDir,
    assertions.ok ? expectedFiles : [...expectedFiles, "failures.md"],
  );
  if (manifest.missing.length > 0) {
    assertions = runAssertions(suiteDir, [
      ...checks,
      {
        id: "artifact-manifest-complete",
        fn: () => false,
        error: `missing required artifact(s): ${manifest.missing.join(", ")}`,
      },
    ]);
    writeSummary(suiteDir, { ...summary, ok: false });
    writeManifest(suiteDir, [...expectedFiles, "failures.md"]);
  }
  return assertions;
}

/**
 * @param {string} suiteDir
 * @param {string} targetName
 * @param {string} suiteName
 * @param {CrabboxResult} result
 * @param {string} phase
 */
function failTransportSuite(suiteDir, targetName, suiteName, result, phase) {
  writeFileSync(resolve(suiteDir, `crabbox.${phase}.stdout.txt`), result.stdout);
  writeFileSync(resolve(suiteDir, `crabbox.${phase}.stderr.txt`), result.stderr);
  writeExitCode(suiteDir, result.code, result.signal);
  const assertions = finalizeSuiteArtifacts(
    suiteDir,
    [
      {
        id: phase,
        fn: () => false,
        error: `Crabbox ${phase} failed: ${(nonempty(result.stderr) ?? nonempty(result.stdout) ?? "unknown").slice(-500)}`,
      },
    ],
    { target: targetName, suite: suiteName, exitCode: result.code, signal: result.signal, phase },
    [
      "summary.json",
      "target.json",
      "suite.json",
      "command.txt",
      "exit-code.txt",
      `crabbox.${phase}.stdout.txt`,
      `crabbox.${phase}.stderr.txt`,
      "assertions.json",
    ],
  );
  return { ok: false, suiteDir, assertions };
}

/**
 * @param {TargetConfig} config
 * @param {string} targetName
 * @param {string} suiteName
 * @param {CrabboxResult} warmup
 */
function createWarmupFailureResult(config, targetName, suiteName, warmup) {
  const runId = makeRunId();
  const suiteDir = createSuiteDir(config.artifactRoot, runId, targetName, suiteName);
  const slug = `${config.packageName ?? "pi-oracle"}-${targetName}`;
  writeFileSync(
    resolve(suiteDir, "target.json"),
    JSON.stringify(
      {
        targetName,
        platform: platformForTarget(targetName),
        slug,
        runId,
        writtenAt: new Date().toISOString(),
      },
      null,
      2,
    ),
  );
  writeFileSync(
    resolve(suiteDir, "suite.json"),
    JSON.stringify({ suiteName, writtenAt: new Date().toISOString() }, null, 2),
  );
  writeCommand(suiteDir, `crabbox warmup ${targetName}`);
  return failTransportSuite(suiteDir, targetName, suiteName, warmup, "warmup");
}

/**
 * @param {TargetConfig} config
 * @param {string} targetName
 * @param {string} leaseId
 * @param {CrabboxResult} stopResult
 */
function createStopFailureResult(config, targetName, leaseId, stopResult) {
  const suiteName = "lease-cleanup";
  const runId = makeRunId();
  const suiteDir = createSuiteDir(config.artifactRoot, runId, targetName, suiteName);
  writeFileSync(
    resolve(suiteDir, "target.json"),
    JSON.stringify(
      {
        targetName,
        platform: platformForTarget(targetName),
        leaseId,
        runId,
        writtenAt: new Date().toISOString(),
      },
      null,
      2,
    ),
  );
  writeFileSync(
    resolve(suiteDir, "suite.json"),
    JSON.stringify({ suiteName, writtenAt: new Date().toISOString() }, null, 2),
  );
  writeCommand(suiteDir, `crabbox stop ${targetName} --id ${leaseId}`);
  writeExitCode(suiteDir, stopResult.code, stopResult.signal);
  writeStopArtifacts(suiteDir, stopResult);
  const assertions = finalizeSuiteArtifacts(
    suiteDir,
    [{ id: "lease-stop", fn: () => false, error: `stop exit ${stopResult.code}` }],
    { target: targetName, suite: suiteName, exitCode: stopResult.code, signal: stopResult.signal },
    [
      "summary.json",
      "target.json",
      "suite.json",
      "command.txt",
      "exit-code.txt",
      "crabbox.stop.stdout.txt",
      "crabbox.stop.stderr.txt",
      "crabbox.stop.exit-code.txt",
      "assertions.json",
    ],
  );
  return { ok: false, suiteDir, assertions };
}

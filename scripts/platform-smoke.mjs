#!/usr/bin/env node

import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs as parseNodeArgs } from "node:util";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const repoRoot = resolve(__dirname, "..");
/** @typedef {typeof import("../platform-smoke.config.mjs").default & import("../platform-smoke.config.mjs").SmokeOptions} Config */

/** @param {Config | { default: Config }} mod */
function configFromModule(mod) {
  return "default" in mod ? mod.default : mod;
}

/** @returns {Promise<Config | null>} */
async function loadConfig() {
  try {
    return configFromModule(await import("../platform-smoke.config.mjs"));
  } catch {
    return null;
  }
}

/** @param {Config | null} config */
function printHelp(config) {
  const smoke = config?.realSmoke;
  console.log(`Usage: node scripts/platform-smoke.mjs <command> [options]

Commands:
  doctor [--target <names>]   Run preflight checks for required or selected targets
  run --target <names>       Run one or more comma-separated targets concurrently
  run --suite <name>         Run one suite on the configured target(s)

Options:
  --target       Comma-separated target names. Supported: macos,ubuntu
  --suite        Suite name. Supported: platform-build,real-extension
  --help, -h     Show this help

Examples:
  node scripts/platform-smoke.mjs doctor
  node scripts/platform-smoke.mjs run --target macos
  node scripts/platform-smoke.mjs run --target ubuntu
  node scripts/platform-smoke.mjs run --target macos,ubuntu --suite platform-build
  node scripts/platform-smoke.mjs run --target macos,ubuntu --suite real-extension

Canonical workflows:
  Everyday local iteration: npm run verify:oracle
  Platform-sensitive changes: npm run smoke:platform:doctor, then focused run --target <target> --suite <suite>
  Platform matrix proof: npm run smoke:platform:all
  Full release gate: npm run release:check

Environment:
  PI_ORACLE_SMOKE_CRABBOX        Crabbox binary override (defaults to PATH)
  PI_ORACLE_SMOKE_MAC_HOST       macOS SSH host (default: localhost)
  PI_ORACLE_SMOKE_MAC_PORT       macOS SSH port (default: 22)
  PI_ORACLE_SMOKE_MAC_USER       macOS SSH user (default: $USER)
  PI_ORACLE_SMOKE_MAC_WORK_ROOT  macOS Crabbox work root
  PI_ORACLE_SMOKE_UBUNTU_IMAGE   Optional local-container image override
  PI_ORACLE_RELEASE_TARBALL      Use this retained tarball for the packed platform suites
  PI_ORACLE_RELEASE_SHA256       Expected SHA-256 of the retained tarball, when supplied
  PI_ORACLE_REAL_TEST_MODEL_AGENT Set to 1 for a live model-agent run (off by default)
  PI_ORACLE_REAL_TEST_PROVIDER   Real smoke provider (default: ${smoke?.defaultProvider ?? "unavailable"})
  PI_ORACLE_REAL_TEST_MODEL      Real smoke model (default: ${smoke?.defaultModel ?? "unavailable"})
  ${smoke?.authEnvByProvider[smoke.defaultProvider]?.[0] ?? "unavailable"}                 Default provider API key for optional model-agent runs

Exit codes:
  0    All checks or selected platform suites passed
  1    Invalid arguments, preflight failure, or one or more suites failed
  130  Interrupted by SIGINT
  143  Terminated by SIGTERM
`);
}

/**
 * @param {string[]} argv
 * @returns {{ command: "run" | "doctor" | "help" | null, target: string | null, suite: string | null }}
 */
function parseCliArgs(argv) {
  const { values, positionals } = parseNodeArgs({
    args: argv.slice(2),
    options: {
      help: { type: "boolean", short: "h", default: false },
      target: { type: "string" },
      suite: { type: "string" },
    },
    allowPositionals: true,
    strict: true,
  });
  if (values.help) {
    return { command: "help", target: null, suite: null };
  }
  if (positionals.length > 1) {
    throw new Error(`unknown argument: ${String(positionals[1])}`);
  }
  const rawCommand = positionals[0];
  /** @type {"run" | "doctor" | "help" | null} */
  let command = null;
  if (rawCommand === "doctor" || rawCommand === "run") {
    command = rawCommand;
  } else if (rawCommand !== undefined) {
    throw new Error(`unknown argument: ${rawCommand}`);
  }
  return {
    command,
    target: values.target ?? null,
    suite: values.suite ?? null,
  };
}

/** @param {string} value */
function splitCsv(value) {
  return value
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

/**
 * @param {import("../platform-smoke.config.mjs").SmokeOptions} config
 * @param {string[]} targets
 * @param {string[]} suites
 */
function validateSelection(config, targets, suites) {
  const supportedTargets = new Set(config.requiredTargets ?? ["ubuntu"]);
  const supportedSuites = new Set(config.requiredSuites ?? ["platform-build"]);
  for (const target of targets) {
    if (!supportedTargets.has(target)) {
      throw new Error(`unsupported target: ${target}`);
    }
  }
  for (const suite of suites) {
    if (!supportedSuites.has(suite)) {
      throw new Error(`unsupported suite: ${suite}`);
    }
  }
}

/**
 * @param {string} inputDir
 * @param {string} tarball
 */
function retainCandidate(inputDir, tarball) {
  const candidate = resolve(inputDir, "candidate");
  copyFileSync(resolve(tarball), candidate);
  const sha256 = createHash("sha256").update(readFileSync(candidate)).digest("hex");
  const expected = process.env["PI_ORACLE_RELEASE_SHA256"];
  if (expected !== undefined && expected !== "" && sha256 !== expected) {
    throw new Error("Retained release candidate checksum changed");
  }
  console.log(`Retained release candidate SHA-256: ${sha256}`);
  return { path: relative(repoRoot, candidate).split(sep).join("/"), sha256 };
}

/**
 * @param {Config} config
 * @param {string[]} targets
 * @param {string[]} suites
 * @param {string | null} singleSuite
 */
async function runTargets(config, targets, suites, singleSuite) {
  /** @type {string | undefined} */
  let inputDir;
  let runConfig = config;
  let handlingSignal = false;
  /** @type {Promise<void> | null} */
  let abortPromise = null;
  const getAbortPromise = () => abortPromise;

  const { isAborted, stopOwnedLeases } = await import("./platform-smoke/crabbox-runner.mjs");

  const cleanupTemp = () => {
    if (inputDir !== undefined) {
      rmSync(inputDir, { recursive: true, force: true });
      inputDir = undefined;
    }
  };

  /** @param {number} exitCode */
  const handleSignal = (exitCode) => {
    if (handlingSignal) {
      return;
    }
    handlingSignal = true;
    process.exitCode = exitCode;
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
    const finish = async () => {
      try {
        await stopOwnedLeases();
      } finally {
        cleanupTemp();
      }
      process.exit(exitCode);
    };
    abortPromise = finish();
    abortPromise.catch(() => {
      cleanupTemp();
      process.exit(exitCode);
    });
  };
  const onSigInt = () => handleSignal(130);
  const onSigTerm = () => handleSignal(143);
  process.on("SIGINT", onSigInt);
  process.on("SIGTERM", onSigTerm);

  try {
    const tarball = process.env["PI_ORACLE_RELEASE_TARBALL"];
    if (tarball !== undefined && tarball !== "") {
      // Crabbox syncs nonignored files, but this repository ignores *.tgz.
      inputDir = mkdtempSync(resolve(repoRoot, ".oracle-release-input-"));
      runConfig = { ...config, releaseCandidate: retainCandidate(inputDir, tarball) };
    }
    if (isAborted()) {
      return;
    }
    const runs = targets.map(async (target) => {
      if (isAborted()) {
        return { ok: false };
      }
      console.log(`\n=== Target: ${target} ===`);
      const { runTargetSuite, runTargetSuites } = await import("./platform-smoke/targets.mjs");
      if (isAborted()) {
        return { ok: false };
      }
      return singleSuite === null
        ? runTargetSuites(runConfig, target, suites)
        : runTargetSuite(runConfig, target, singleSuite);
    });
    // Keep the candidate until every target finishes, then propagate the first rejection in target order.
    await Promise.allSettled(runs);
    if (isAborted()) {
      return;
    }
    const results = await Promise.all(runs);
    if (results.some((result) => !result.ok)) {
      console.error(
        "\nOne or more platform smoke suites failed. Check .artifacts/platform-smoke/ for details.",
      );
      process.exitCode = 1;
    }
  } finally {
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
    const pendingAbort = getAbortPromise();
    if (pendingAbort !== null) {
      await pendingAbort;
    } else {
      cleanupTemp();
    }
  }
}

/**
 * @param {string | null} value
 * @param {Config} config
 */
function selectTargets(value, config) {
  const targets = value === null || value === "" ? config.requiredTargets : splitCsv(value);
  if (targets.length === 0) {
    throw new Error("--target did not resolve to any targets");
  }
  return targets;
}

async function main() {
  const config = await loadConfig();
  const args = parseCliArgs(process.argv);
  if (args.command === null || args.command === "help") {
    printHelp(config);
    process.exit(args.command === "help" ? 0 : 1);
  }
  if (!config) {
    throw new Error("platform-smoke.config.mjs not found or failed to load");
  }
  const targets = selectTargets(args.target, config);
  if (args.command === "doctor") {
    validateSelection(config, targets, config.requiredSuites);
    const { runDoctor } = await import("./platform-smoke/doctor.mjs");
    await runDoctor({ ...config, requiredTargets: targets });
    return;
  }
  const singleSuite = args.suite === "" ? null : args.suite;
  const suites = singleSuite === null ? config.requiredSuites : [singleSuite];
  if (suites.length === 0) {
    throw new Error("--suite did not resolve to any suites");
  }
  validateSelection(config, targets, suites);
  await runTargets(config, targets, suites, singleSuite);
}

main().catch((/** @type {unknown} */ error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});

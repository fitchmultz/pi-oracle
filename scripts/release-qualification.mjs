#!/usr/bin/env node
// Release qualification runner for exercising a retained pi-oracle npm candidate
// against both official and fork Pi hosts.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs as parseNodeArgs } from "node:util";

import { handleSmokeSignals, trackSmokeChild, USE_PROCESS_GROUP } from "./smoke-process.mjs";

const SIGKILL_ESCALATION_MS = 5_000;

/**
 * @typedef {{
 *   automationDir: string,
 *   candidateDir: string,
 *   forkDir: string,
 *   extensionDir: string,
 *   evidenceRoot: string,
 *   officialVersion: string,
 *   forkRef: string,
 *   tempRoot: string,
 * }} QualificationArgs
 *
 * @typedef {{
 *   filename: string,
 *   sha256: string,
 *   tarballPath: string,
 * }} CandidateManifest
 *
 * @typedef {{
 *   cli: string,
 *   version: string,
 *   packageDir: string,
 *   provenanceRef: string | undefined,
 * }} PreparedHost
 *
 * @typedef {{
 *   isolatedEnvironment: (dir: string) => unknown,
 *   prepareHost: (
 *     dir: string,
 *     flavor: "official" | "fork",
 *     target: string,
 *     env: Record<string, string>,
 *   ) => unknown,
 * }} AutomationApi
 */

const HEAVY_EVIDENCE_SUBDIRS = [
  ["packed-install", "pi-project"],
  ["packed-install", "pack"],
  ["agent1"],
  ["agent2"],
  ["sessions1"],
  ["sessions2"],
  ["jobs1"],
  ["jobs2"],
];

function usage() {
  console.log(`Usage: node scripts/release-qualification.mjs [options]

Required options:
  --automation-dir <dir>      Checkout directory of fitchmultz/.github automation
  --candidate-dir <dir>       Directory containing release.json and retained candidate tarball
  --fork-dir <dir>            Directory containing the prepared fork package artifact
  --extension-dir <dir>       Checkout directory of pi-oracle
  --evidence-root <dir>       Parent directory where a managed qual-* evidence directory is created
  --official-version <ver>    Resolved official Pi version
  --fork-ref <ref>            Expected resolved fork commit SHA

Optional options:
  --temp-root <dir>           Scratch directory parent (default: $RUNNER_TEMP or OS temp dir)
  --help, -h                  Show this help

Exit codes:
  0    Qualification passed on official and fork hosts
  1    Invalid arguments, contract validation failure, or smoke failure
  130  Interrupted by SIGINT
  143  Terminated by SIGTERM`);
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @param {string} label
 * @returns {string}
 */
function requireNonEmptyString(value, label) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`Expected non-empty string for ${label}`);
  }
  return value;
}

/**
 * @param {unknown} value
 * @returns {value is ((dir: string) => unknown)}
 */
function isIsolatedEnvironmentFn(value) {
  return typeof value === "function";
}

/**
 * @param {unknown} value
 * @returns {value is ((dir: string, flavor: "official" | "fork", target: string, env: Record<string, string>) => unknown)}
 */
function isPrepareHostFn(value) {
  return typeof value === "function";
}

/**
 * @param {string[]} argv
 * @returns {{ help: true } | { help: false, options: QualificationArgs }}
 */
function parseCliArgs(argv) {
  const { values } = parseNodeArgs({
    args: argv.slice(2),
    options: {
      help: { type: "boolean", short: "h", default: false },
      "automation-dir": { type: "string" },
      "candidate-dir": { type: "string" },
      "fork-dir": { type: "string" },
      "extension-dir": { type: "string" },
      "evidence-root": { type: "string" },
      "official-version": { type: "string" },
      "fork-ref": { type: "string" },
      "temp-root": { type: "string" },
    },
    allowPositionals: false,
    strict: true,
  });
  if (values.help) {
    return { help: true };
  }

  const runnerTemp = process.env["RUNNER_TEMP"]?.trim();
  const defaultTempRoot = runnerTemp !== undefined && runnerTemp !== "" ? runnerTemp : tmpdir();
  const tempRoot =
    values["temp-root"] === undefined
      ? defaultTempRoot
      : requireNonEmptyString(values["temp-root"], "--temp-root");

  return {
    help: false,
    options: {
      automationDir: resolve(requireNonEmptyString(values["automation-dir"], "--automation-dir")),
      candidateDir: resolve(requireNonEmptyString(values["candidate-dir"], "--candidate-dir")),
      forkDir: resolve(requireNonEmptyString(values["fork-dir"], "--fork-dir")),
      extensionDir: resolve(requireNonEmptyString(values["extension-dir"], "--extension-dir")),
      evidenceRoot: resolve(requireNonEmptyString(values["evidence-root"], "--evidence-root")),
      officialVersion: requireNonEmptyString(values["official-version"], "--official-version"),
      forkRef: requireNonEmptyString(values["fork-ref"], "--fork-ref"),
      tempRoot: resolve(tempRoot),
    },
  };
}

/**
 * @param {string} modulePath
 * @returns {Promise<unknown>}
 */
async function importDynamicModule(modulePath) {
  return import(pathToFileURL(modulePath).href);
}

/**
 * @param {string} automationDir
 * @returns {Promise<AutomationApi>}
 */
async function loadAutomationApi(automationDir) {
  const workspacePath = join(automationDir, "scripts", "workspace.mjs");
  const hostsPath = join(automationDir, "scripts", "hosts.mjs");
  const [workspaceMod, hostsMod] = await Promise.all([
    importDynamicModule(workspacePath),
    importDynamicModule(hostsPath),
  ]);
  if (!isRecord(workspaceMod)) {
    throw new Error(`Expected module namespace object from ${workspacePath}`);
  }
  if (!isRecord(hostsMod)) {
    throw new Error(`Expected module namespace object from ${hostsPath}`);
  }
  const isolatedEnvironment = workspaceMod["isolatedEnvironment"];
  const prepareHost = hostsMod["prepareHost"];
  if (!isIsolatedEnvironmentFn(isolatedEnvironment)) {
    throw new Error(`Missing exported function isolatedEnvironment in ${workspacePath}`);
  }
  if (!isPrepareHostFn(prepareHost)) {
    throw new Error(`Missing exported function prepareHost in ${hostsPath}`);
  }
  return { isolatedEnvironment, prepareHost };
}

/**
 * @param {string} candidateDir
 * @returns {CandidateManifest}
 */
function readCandidateManifest(candidateDir) {
  const manifestPath = join(candidateDir, "release.json");
  /** @type {unknown} */
  const parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (!isRecord(parsed)) {
    throw new Error(`${manifestPath}: expected JSON object`);
  }
  const filename = requireNonEmptyString(parsed["filename"], `${manifestPath}#filename`);
  const sha256 = requireNonEmptyString(parsed["sha256"], `${manifestPath}#sha256`);
  if (!/^[0-9a-f]{64}$/.test(sha256)) {
    throw new Error(`${manifestPath}#sha256: expected 64 lowercase hex characters`);
  }
  const tarballPath = resolve(candidateDir, filename);
  const rel = relative(candidateDir, tarballPath);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`${manifestPath}#filename escapes candidate directory: ${filename}`);
  }
  if (!existsSync(tarballPath)) {
    throw new Error(`Retained candidate tarball not found: ${tarballPath}`);
  }
  return { filename, sha256, tarballPath };
}

/**
 * @param {unknown} value
 * @param {string} label
 * @returns {Record<string, string>}
 */
function validateEnvRecord(value, label) {
  if (!isRecord(value)) {
    throw new Error(`Expected object from ${label}`);
  }
  /** @type {Record<string, string>} */
  const env = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== "string") {
      throw new Error(`Expected string value for ${label}[${key}]`);
    }
    env[key] = entry;
  }
  return env;
}

/**
 * @param {unknown} value
 * @param {"official" | "fork"} flavor
 * @returns {PreparedHost}
 */
function validatePreparedHost(value, flavor) {
  if (!isRecord(value)) {
    throw new Error(`Expected host object from prepareHost(${flavor})`);
  }
  const cli = requireNonEmptyString(value["cli"], `prepareHost(${flavor}).cli`);
  const version = requireNonEmptyString(value["version"], `prepareHost(${flavor}).version`);
  const packageDir = requireNonEmptyString(
    value["packageDir"],
    `prepareHost(${flavor}).packageDir`,
  );
  /** @type {string | undefined} */
  let provenanceRef;
  if (flavor === "fork") {
    const provenance = value["provenance"];
    if (!isRecord(provenance)) {
      throw new Error("Expected provenance object from prepareHost(fork)");
    }
    provenanceRef = requireNonEmptyString(provenance["ref"], "prepareHost(fork).provenance.ref");
  }
  return { cli, version, packageDir, provenanceRef };
}

/** @param {string} runEvidenceRoot */
function pruneHeavyEvidence(runEvidenceRoot) {
  for (const flavor of ["official", "fork"]) {
    const flavorDir = join(runEvidenceRoot, flavor);
    if (!existsSync(flavorDir)) {
      continue;
    }
    for (const runEntry of readdirSync(flavorDir)) {
      const runDir = join(flavorDir, runEntry);
      for (const segments of HEAVY_EVIDENCE_SUBDIRS) {
        rmSync(join(runDir, ...segments), { recursive: true, force: true });
      }
    }
  }
}

/**
 * @param {Awaited<ReturnType<typeof trackSmokeChild>["done"]>} outcome
 * @param {"official" | "fork"} flavor
 */
function checkSmokeOutcome(outcome, flavor) {
  if (outcome.error !== undefined) {
    throw outcome.error;
  }
  if (outcome.code !== 0) {
    const detail =
      outcome.signal !== null
        ? `terminated by signal ${outcome.signal}`
        : `exited with code ${String(outcome.code)}`;
    throw new Error(`Qualification smoke failed for ${flavor} host (${detail})`);
  }
}

/**
 * @param {QualificationArgs} options
 */
async function qualify(options) {
  const api = await loadAutomationApi(options.automationDir);
  const candidate = readCandidateManifest(options.candidateDir);
  const smokeScript = join(options.extensionDir, "scripts", "oracle-real-smoke.mjs");
  if (!existsSync(smokeScript)) {
    throw new Error(`Smoke script not found: ${smokeScript}`);
  }

  mkdirSync(options.evidenceRoot, { recursive: true });
  mkdirSync(options.tempRoot, { recursive: true });

  const runEvidenceRoot = mkdtempSync(join(options.evidenceRoot, "qual-"));
  const scratchRoot = mkdtempSync(join(options.tempRoot, "oracle-qual-"));
  /** @type {ReturnType<typeof trackSmokeChild> | undefined} */
  let activeChild;
  const signals = handleSmokeSignals(async () => {
    activeChild?.stop(SIGKILL_ESCALATION_MS);
    await activeChild?.done;
  });
  try {
    /** @type {readonly [flavor: "official" | "fork", target: string][]} */
    const hosts = [
      ["official", options.officialVersion],
      ["fork", options.forkDir],
    ];
    for (const [flavor, target] of hosts) {
      if (signals.isInterrupted()) {
        break;
      }
      const env = validateEnvRecord(
        api.isolatedEnvironment(join(scratchRoot, flavor, "env")),
        `isolatedEnvironment(${flavor})`,
      );
      const rawHost = await api.prepareHost(join(scratchRoot, flavor, "host"), flavor, target, env);
      if (signals.isInterrupted()) {
        break;
      }
      const host = validatePreparedHost(rawHost, flavor);
      if (flavor === "fork") {
        assert.equal(host.provenanceRef, options.forkRef);
      }
      const child = spawn(process.execPath, [smokeScript, "run", "--mode", "packed"], {
        cwd: options.extensionDir,
        stdio: "inherit",
        detached: USE_PROCESS_GROUP,
        env: {
          ...env,
          PI_HOST_CLI: host.cli,
          PI_COMPAT_EXPECTED_VERSION: host.version,
          PI_PACKAGE_DIR: host.packageDir,
          PI_ORACLE_RELEASE_TARBALL: candidate.tarballPath,
          PI_ORACLE_RELEASE_SHA256: candidate.sha256,
          PI_ORACLE_REAL_TEST_ARTIFACT_ROOT: join(runEvidenceRoot, flavor),
        },
      });
      activeChild = trackSmokeChild(child, 0, SIGKILL_ESCALATION_MS);
      const outcome = await activeChild.done;
      activeChild = undefined;
      if (!signals.isInterrupted()) {
        checkSmokeOutcome(outcome, flavor);
      }
    }
  } finally {
    await signals.drain();
    signals.dispose();
    try {
      pruneHeavyEvidence(runEvidenceRoot);
    } finally {
      rmSync(scratchRoot, { recursive: true, force: true });
    }
  }
}

try {
  const parsed = parseCliArgs(process.argv);
  if (parsed.help) {
    usage();
  } else {
    await qualify(parsed.options);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode ??= 1;
}

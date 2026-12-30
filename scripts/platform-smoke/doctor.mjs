// Preflight checks for the pi-oracle Crabbox platform smoke gate.

import { execFileSync, execSync, spawnSync } from "node:child_process";
import { accessSync, constants, mkdirSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { isRecord } from "./artifacts.mjs";
/** @import { SmokeOptions } from "../../platform-smoke.config.mjs" */
import { buildTargetBaseArgs, nonempty, ubuntuImage } from "./crabbox-runner.mjs";

let failures = 0;

/** @param {string} label */
function ok(label) {
  console.log(`  ✓ ${label}`);
}
/** @param {string} label */
function warn(label) {
  console.error(`  ⚠ ${label}`);
}
/** @param {string} label */
function fail(label) {
  console.error(`  ✗ ${label}`);
  failures += 1;
}
/** @param {string} name */
function env(name) {
  return process.env[name] ?? "";
}
/** @param {string | undefined} value */
function truthy(value) {
  return /^(1|true|yes|on)$/i.test(value ?? "");
}

/**
 * @param {string} command
 * @param {string[]} args
 * @param {import('node:child_process').ExecFileSyncOptionsWithBufferEncoding} [opts]
 */
function silent(command, args, opts = {}) {
  try {
    return execFileSync(command, args, { timeout: 20_000, stdio: "pipe", ...opts })
      .toString()
      .trim();
  } catch {
    return null;
  }
}

/**
 * @param {string} command
 * @param {import('node:child_process').ExecSyncOptionsWithBufferEncoding} [opts]
 */
function shell(command, opts = {}) {
  try {
    return execSync(command, { timeout: 20_000, stdio: "pipe", ...opts })
      .toString()
      .trim();
  } catch {
    return null;
  }
}

/** @param {string} command */
function resolveCommand(command) {
  if (command === "") {
    return null;
  }
  if (command.includes("/") || command.includes("\\")) {
    return command;
  }
  return shell(`command -v ${command}`) ?? command;
}

/**
 * @param {string} actual
 * @param {string | number} required
 */
function compareVersions(actual, required) {
  const a = actual.split(".").map((part) => Number.parseInt(part, 10));
  const b = String(required)
    .split(".")
    .map((part) => Number.parseInt(part, 10));
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const av = Number.isFinite(a[i]) ? (a[i] ?? 0) : 0;
    const bv = Number.isFinite(b[i]) ? (b[i] ?? 0) : 0;
    if (av > bv) {
      return 1;
    }
    if (av < bv) {
      return -1;
    }
  }
  return 0;
}

/** @param {SmokeOptions} config */
function requiredRealSmokeAuthEnv(config) {
  if (!(config.requiredSuites ?? []).includes("real-extension")) {
    return [];
  }
  if (!truthy(process.env["PI_ORACLE_REAL_TEST_MODEL_AGENT"])) {
    return [];
  }
  const provider =
    nonempty(process.env["PI_ORACLE_REAL_TEST_PROVIDER"]) ?? config.realSmoke?.defaultProvider;
  return provider === undefined ? [] : (config.realSmoke?.authEnvByProvider?.[provider] ?? []);
}

/**
 * @param {string | null} text
 * @returns {unknown}
 */
function parseJson(text) {
  if (text === null) {
    return null;
  }
  try {
    return JSON.parse(text);
  } catch {
    return;
  }
}

/**
 * @param {string} cbox
 * @param {string} label
 * @param {string[]} args
 */
function runCrabboxDoctor(cbox, label, args, timeout = 120_000) {
  const output = silent(cbox, ["doctor", ...args, "--json"], {
    env: { ...process.env, CRABBOX_SYNC_GIT_SEED: "false" },
    timeout,
  });
  if (output === null || output === "") {
    fail(`crabbox doctor ${label} failed`);
    return;
  }
  const parsed = parseJson(output);
  if (!isRecord(parsed) || typeof parsed["ok"] !== "boolean") {
    fail(`could not parse ${label} Crabbox doctor JSON`);
  } else if (parsed["ok"]) {
    ok(`${label} provider OK`);
  } else {
    /** @type {unknown} */
    const error = parsed["error"] ?? "not ok";
    fail(`${label} doctor failed: ${String(error)}`);
  }
}

/**
 * @param {string} cbox
 * @param {string} targetName
 * @param {SmokeOptions} config
 */
function runTargetToolProbe(cbox, targetName, config) {
  const required = ["node", "npm", "git", "rsync"];
  const command = `missing=""; for tool in ${required.join(" ")}; do command -v "$tool" >/dev/null 2>&1 || missing="$missing $tool"; done; if [ -n "$missing" ]; then echo "missing=$missing"; exit 1; fi; echo tools-ok`;
  const baseArgs = buildTargetBaseArgs(targetName, config);
  if (targetName === "macos") {
    baseArgs.push("--reclaim");
  }
  const probe = spawnSync(cbox, ["run", ...baseArgs, "--no-sync", "--shell", command], {
    encoding: "utf8",
    env: { ...process.env, CRABBOX_SYNC_GIT_SEED: "false" },
    timeout: 180_000,
  });
  if (!probe.error && probe.status === 0 && probe.stdout.includes("tools-ok")) {
    ok(`${targetName} required target tools OK`);
    return;
  }
  fail(`${targetName} required target tools missing or probe failed: ${probeFailure(probe)}`);
}

/** @param {{signal: NodeJS.Signals | null, status: number | null, error?: Error | undefined, stdout: string | null, stderr: string | null}} probe */
function probeFailure({ signal, status, error, stdout, stderr }) {
  const outcome =
    error?.message ?? (signal !== null ? `signal ${signal}` : `exit ${String(status)}`);
  const details = [`Crabbox ${outcome}`];
  for (const [stream, output] of Object.entries({ stderr, stdout })) {
    const tail = output?.trim().split(/\r?\n/).slice(-3).join(" | ");
    if (tail !== undefined && tail !== "") {
      details.push(`${stream}: ${tail}`);
    }
  }
  return details.join("; ");
}

function verifyPackageExclusions() {
  const forbiddenPatterns = [
    /^\.env(?:\.|$)/,
    /^\.artifacts(?:\/|$)/,
    /^\.crabbox(?:\/|$)/,
    /^\.debug(?:\/|$)/,
    /^\.platform-smoke-runs(?:\/|$)/,
    /\.tgz$/,
  ];
  const output = silent("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    timeout: 120_000,
  });
  if (output === null || output === "") {
    fail("npm pack --dry-run --json failed");
    return;
  }
  const parsed = parseJson(output);
  // npm 11 returns an array; npm 12 keys the same records by package name.
  /** @type {unknown} */
  let pack;
  if (Array.isArray(parsed)) {
    pack = parsed[0];
  } else if (isRecord(parsed)) {
    [pack] = Object.values(parsed);
  }
  const entries = isRecord(pack) ? pack["files"] : undefined;
  if (!Array.isArray(entries) || entries.length === 0) {
    fail("npm pack --dry-run --json returned missing or malformed file list");
    return;
  }
  /** @type {string[]} */
  const files = [];
  for (const entry of entries) {
    if (!isRecord(entry) || typeof entry["path"] !== "string" || entry["path"] === "") {
      fail("npm pack --dry-run --json returned a malformed file entry");
      return;
    }
    files.push(entry["path"]);
  }
  const forbidden = files.filter((file) => forbiddenPatterns.some((pattern) => pattern.test(file)));
  if (forbidden.length > 0) {
    fail(`forbidden files in package: ${forbidden.join(", ")}`);
  } else {
    ok("package excludes local env/artifact/debug state");
  }
}

/**
 * @param {string} dir
 * @returns {string[]}
 */
function findForbiddenFiles(dir, depth = 0) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    const matches =
      entry.name === ".env" || entry.name.startsWith(".env.") || entry.name.endsWith(".tgz");
    if (matches) {
      files.push(relative(process.cwd(), path));
    }
    if (entry.isDirectory() && depth < 2) {
      files.push(...findForbiddenFiles(path, depth + 1));
    }
  }
  return files;
}

function verifyRepoForbiddenFiles() {
  const forbidden = findForbiddenFiles(process.cwd());
  if (forbidden.length > 0) {
    fail(`forbidden local secret/package artifact(s): ${forbidden.join(", ")}`);
  } else {
    ok("no .env/.env.* or package tarballs at repo root depth");
  }
  for (const dir of [".artifacts", ".crabbox", ".debug", ".platform-smoke-runs"]) {
    const ignored = silent("git", ["check-ignore", "-q", `${dir}/probe`]) !== null;
    if (ignored) {
      ok(`${dir}/ is gitignored`);
    } else {
      fail(`${dir}/ must be gitignored`);
    }
  }
  const trackedForbidden = silent("git", [
    "ls-files",
    ".env*",
    "*.tgz",
    ".artifacts/*",
    ".crabbox/*",
    ".debug/*",
    ".platform-smoke-runs/*",
  ]);
  if (trackedForbidden !== null && trackedForbidden !== "") {
    fail(`forbidden tracked local state: ${trackedForbidden}`);
  } else {
    ok("no forbidden local state is tracked");
  }
  verifyPackageExclusions();
}

/**
 * @param {SmokeOptions} config
 * @param {boolean} hasMac
 * @param {boolean} hasUbuntu
 */
function checkEnvironment(config, hasMac, hasUbuntu) {
  console.log("\n── Environment ──");
  const binary = env("PI_ORACLE_SMOKE_CRABBOX");
  const cbox = binary === "" ? "crabbox" : binary;
  ok(
    `Crabbox binary = ${resolveCommand(cbox) ?? cbox}${binary !== "" ? " (env override)" : " (PATH)"}`,
  );
  if (hasMac) {
    ok(`PI_ORACLE_SMOKE_MAC_HOST = ${nonempty(env("PI_ORACLE_SMOKE_MAC_HOST")) ?? "localhost"}`);
    ok(`PI_ORACLE_SMOKE_MAC_PORT = ${nonempty(env("PI_ORACLE_SMOKE_MAC_PORT")) ?? "22"}`);
    ok(`PI_ORACLE_SMOKE_MAC_USER = ${nonempty(env("PI_ORACLE_SMOKE_MAC_USER")) ?? env("USER")}`);
  }
  if (hasUbuntu) {
    ok(`PI_ORACLE_SMOKE_UBUNTU_IMAGE = ${ubuntuImage(config)}`);
  }

  return cbox;
}

/**
 * @param {string} cbox
 * @param {SmokeOptions} config
 */
function checkCrabbox(cbox, config) {
  console.log("\n── Crabbox ──");
  const resolvedCbox = resolveCommand(cbox) ?? cbox;
  try {
    accessSync(resolvedCbox, constants.X_OK);
    ok(`binary executable: ${resolvedCbox}`);
  } catch {
    fail(`${resolvedCbox} is not executable`);
  }
  const version = silent(cbox, ["--version"]);
  const versionLine = version?.split("\n")[0] ?? "";
  if (nonempty(version) !== undefined) {
    ok(`version: ${versionLine}`);
  } else {
    fail("could not read Crabbox version");
  }
  const requiredVersion = nonempty(config.requiredCrabbox?.minVersion);
  if (requiredVersion !== undefined && versionLine !== "") {
    if (compareVersions(versionLine, requiredVersion) >= 0) {
      ok(`required version: ${requiredVersion}+`);
    } else {
      fail(`Crabbox version mismatch: need ${requiredVersion}+, got ${versionLine}`);
    }
  }
}

/**
 * @param {string} cbox
 * @param {SmokeOptions} config
 * @param {boolean} hasMac
 * @param {boolean} hasUbuntu
 */
function checkProviders(cbox, config, hasMac, hasUbuntu) {
  const providers = silent(cbox, ["providers"], { timeout: 30_000 }) ?? "";
  const neededProviders = new Set([
    ...(hasMac ? ["ssh"] : []),
    ...(hasUbuntu ? ["local-container"] : []),
  ]);
  for (const provider of neededProviders) {
    if (new RegExp(`^${provider}$`, "m").test(providers)) {
      ok(`provider available: ${provider}`);
    } else {
      fail(`crabbox providers missing ${provider}`);
    }
  }
  if (hasMac) {
    runCrabboxDoctor(cbox, "macOS static SSH", buildTargetBaseArgs("macos", config), 120_000);
  }
  if (hasUbuntu) {
    runCrabboxDoctor(cbox, "local-container", buildTargetBaseArgs("ubuntu", config), 120_000);
  }
}

/**
 * @param {SmokeOptions} config
 * @param {boolean} hasUbuntu
 */
function checkHostTools(config, hasUbuntu) {
  console.log("\n── Host tools ──");
  /** @type {[string, string][]} */
  const hostTools = [
    ["Node", "node --version"],
    ["npm", "npm --version"],
    ["git", "git --version"],
    ["tar", "tar --version"],
    ["rsync", "rsync --version"],
  ];
  if (hasUbuntu) {
    hostTools.unshift(["Docker", "docker info --format '{{.ServerVersion}}'"]);
  }
  for (const [name, command] of hostTools) {
    const output = shell(command);
    if (output !== null && output !== "") {
      ok(`${name}: ${output.split("\n")[0] ?? ""}`);
    } else {
      fail(`${name} not found or unavailable`);
    }
  }
  const nodeVersion = shell("node --version");
  if (nodeVersion !== null && nodeVersion !== "") {
    const major = Number(nodeVersion.replace(/^v/, "").split(".")[0]);
    const requiredMajor = config.nodeValidationMajor ?? 26;
    if (major < requiredMajor) {
      fail(`Node ${nodeVersion}; need ${requiredMajor}+ for smoke validation`);
    }
  }
}

/** @param {SmokeOptions} config */
function checkAuth(config) {
  console.log("\n── Auth environment ──");
  const requiredAuth = requiredRealSmokeAuthEnv(config);
  if (requiredAuth.length === 0) {
    ok("no real-smoke auth env required by configured suites");
    return;
  }
  const present = requiredAuth.filter((name) => env(name) !== "");
  if (present.length > 0) {
    for (const name of present) {
      ok(`${name} = (present, redacted)`);
    }
  } else {
    fail(`${requiredAuth.join(" or ")} missing for required real-extension suite`);
  }
}

/** @param {SmokeOptions} config */
function checkArtifactRoot(config) {
  console.log("\n── Artifact root ──");
  const artifactRoot = resolve(process.cwd(), config.artifactRoot ?? ".artifacts/platform-smoke");
  try {
    mkdirSync(artifactRoot, { recursive: true });
    const probe = resolve(artifactRoot, ".doctor-write-test");
    writeFileSync(probe, "ok");
    unlinkSync(probe);
    ok(`writable: ${artifactRoot}`);
  } catch (error) {
    fail(`cannot write artifact root: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function checkHygiene() {
  console.log("\n── Git/package hygiene ──");
  const branch = shell("git branch --show-current");
  if (branch !== null && branch !== "") {
    ok(`branch: ${branch}`);
  } else {
    warn("could not determine branch");
  }
  const status = shell("git status --short");
  if (status !== null && status !== "") {
    warn(`${status.split(/\r?\n/).filter(Boolean).length} uncommitted change(s) under test`);
  } else {
    ok("clean worktree");
  }
  verifyRepoForbiddenFiles();
}

/** @param {SmokeOptions} config */
export async function runDoctor(config) {
  failures = 0;
  const targets = config.requiredTargets ?? [];
  const hasMac = targets.includes("macos");
  const hasUbuntu = targets.includes("ubuntu");
  const cbox = checkEnvironment(config, hasMac, hasUbuntu);
  checkCrabbox(cbox, config);
  checkProviders(cbox, config, hasMac, hasUbuntu);
  checkHostTools(config, hasUbuntu);
  checkAuth(config);
  console.log("\n── Target tools ──");
  for (const target of targets) {
    runTargetToolProbe(cbox, target, config);
  }
  checkArtifactRoot(config);
  checkHygiene();

  console.log(`\n=== Results: ${failures} failure(s) ===`);
  if (failures > 0) {
    process.exitCode = 1;
    console.error("Fix the failures above before running the selected platform suites.");
  } else {
    console.log(`Ready for platform suites on ${targets.join(", ")}.`);
  }
}

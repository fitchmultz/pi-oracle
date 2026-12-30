#!/usr/bin/env node
// Purpose: Run real isolated pi-agent smoke tests against pi-oracle.
// Default mode is packed-install release proof. Source mode is inner-loop/debug only.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  mkdtempSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { parseArgs as parseNodeArgs } from "node:util";
import { gunzipSync, zstdDecompressSync } from "node:zlib";
import config from "../platform-smoke.config.mjs";

const DEFAULT_PROVIDER = config.realSmoke.defaultProvider;
const DEFAULT_MODEL = config.realSmoke.defaultModel;
const DEFAULT_TIMEOUT_MS = 180_000;
const COMMAND_PROBE_TIMEOUT_MS = 15_000;
const EXPECTED_PI_VERSION =
  process.env["PI_COMPAT_EXPECTED_VERSION"] ??
  (await import("../package.json", { with: { type: "json" } })).default.devDependencies[
    "@earendil-works/pi-coding-agent"
  ];
const PACKAGE_NAME = "pi-oracle";
const USE_PROCESS_GROUP = process.platform !== "win32";
const REAP_SIGKILL_MS = 3_000;

/** @typedef {{ child: import("node:child_process").ChildProcess, exited: Promise<void> }} TrackedChild */
/** @type {Set<TrackedChild>} */
const activeChildren = new Set();
let interrupted = false;

function isInterrupted() {
  return interrupted;
}

/** @param {string} filePath @param {unknown} value */
function writeJson(filePath, value) {
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

/** @param {import("node:child_process").ChildProcess} child @param {NodeJS.Signals} signal */
function safeKill(child, signal) {
  if (USE_PROCESS_GROUP && child.pid !== undefined) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Fall through to direct child signal if the process group already exited.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Child may have already exited.
  }
}

/** @param {import("node:child_process").ChildProcess} child @returns {TrackedChild} */
function trackChild(child) {
  /** @type {Promise<void>} */
  const exited = new Promise((resolveExit) => {
    const onDone = () => {
      activeChildren.delete(tracked);
      resolveExit(undefined);
    };
    child.once("close", onDone);
    child.once("error", onDone);
  });
  /** @type {TrackedChild} */
  const tracked = { child, exited };
  activeChildren.add(tracked);
  return tracked;
}

/**
 * @typedef {{ provider: string, model: string }} Model
 * @typedef {Model & { mode: "packed" | "source", cwd: string, installDir: string | undefined, extensionPath: string }} Project
 * @typedef {{ cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number, until?: (() => boolean) | undefined }} CommandOptions
 * @typedef {{ code: number | null, signal: NodeJS.Signals | null | undefined, stdout: string, stderr: string, timedOut: boolean, stoppedAfterCondition: boolean }} CommandResult
 * @typedef {{ prepared: Project, agentDir: string, sessionDir: string, jobsDir: string, outDir: string, timeoutMs: number }} Fixture
 * @typedef {(id: string, condition: boolean, message: string) => asserts condition} SmokeAssert
 */

function usage() {
  console.log(`Usage: node scripts/oracle-real-smoke.mjs <doctor|run> [--mode packed|source]

Modes:
  packed  Release proof. npm pack -> clean pi project -> npm install tarball -> pi install -l --approve -> run through installed package. Default.
  source  Inner-loop/debug only. Loads this checkout with pi --no-extensions -e extensions/oracle/index.ts.

Environment:
  PI_HOST_CLI                  selected Pi manifest bin entry, invoked with this Node executable (default: pi on PATH)
  PI_COMPAT_EXPECTED_VERSION   expected Pi version (default: package development baseline)
  PI_ORACLE_RELEASE_TARBALL   retained tarball to install instead of the newly packed archive
  PI_ORACLE_RELEASE_SHA256    expected retained tarball SHA-256, when supplied
  PI_ORACLE_REAL_TEST_PROVIDER   pi provider for the test agent (default: ${DEFAULT_PROVIDER})
  PI_ORACLE_REAL_TEST_MODEL      pi model for the test agent (default: ${DEFAULT_MODEL})
  PI_ORACLE_REAL_TEST_TIMEOUT_MS per-agent timeout in ms (default: ${DEFAULT_TIMEOUT_MS})
  PI_ORACLE_REAL_TEST_ARTIFACT_ROOT artifact root (default: .artifacts/real-smoke)
  PI_ORACLE_REAL_TEST_KEEP_TMP   keep temporary fixture directory when set to 1/true/yes
  PI_ORACLE_REAL_TEST_MODEL_AGENT run oracle_submit through a credentialed model-agent turn instead of the safe loader command (off by default)
  PI_ORACLE_REAL_TEST_NEGATIVE_SYMLINK run a credentialed symlink rejection check (direct script only; off by default)

Exit codes:
  0    Success
  1    Invalid arguments, failed preflight check, or failed smoke assertion
  130  Interrupted by SIGINT
  143  Terminated by SIGTERM
`);
}

/** @param {string[]} argv */
function parseCliArgs(argv) {
  const { values, positionals } = parseNodeArgs({
    args: argv.slice(2),
    options: { help: { type: "boolean", short: "h" }, mode: { type: "string", default: "packed" } },
    allowPositionals: true,
  });
  if (values.help === true) {
    return { command: "help", mode: "packed" };
  }
  if (positionals.length > 1) {
    throw new Error(`unknown argument: ${String(positionals[1])}`);
  }
  if (!["packed", "source"].includes(values.mode)) {
    throw new Error(`unknown mode: ${values.mode}`);
  }
  return { command: positionals[0] ?? "run", mode: values.mode };
}

/** @param {string} name */
function env(name) {
  const value = process.env[name]?.trim();
  return value === "" ? undefined : value;
}

/** @param {string | undefined} value */
function truthy(value) {
  return ["1", "true", "yes", "on"].includes((value ?? "").toLowerCase());
}

/** @param {string | number | undefined} value @param {string} label */
function positiveTimeoutMs(value, label) {
  const timeoutMs = Number(value ?? DEFAULT_TIMEOUT_MS);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`${label} must be a finite positive millisecond value`);
  }
  return timeoutMs;
}

/** @param {string} command @param {string[]} args */
function invocation(command, args) {
  const selectedCli = command === piCommand() ? env("PI_HOST_CLI") : undefined;
  return selectedCli === undefined
    ? { command, args }
    : { command: process.execPath, args: [selectedCli, ...args] };
}

/** @param {string} command @returns {Promise<boolean>} */
function commandExists(command) {
  if (interrupted) {
    return Promise.resolve(false);
  }
  return new Promise((resolvePromise) => {
    const cli = invocation(command, ["--version"]);
    let settled = false;
    const child = spawn(cli.command, cli.args, { stdio: "ignore", detached: USE_PROCESS_GROUP });
    trackChild(child);
    /** @param {boolean} result */
    const finish = (result) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolvePromise(result);
    };
    const timer = setTimeout(() => {
      safeKill(child, "SIGKILL");
      finish(false);
    }, COMMAND_PROBE_TIMEOUT_MS);
    child.on("error", () => finish(false));
    child.on("exit", (code) => finish(code === 0));
  });
}

/** @param {string} provider */
function authEnvNamesForProvider(provider) {
  /** @type {Record<string, readonly string[]>} */
  const keys = config.realSmoke.authEnvByProvider;
  // The remaining keys are checked locally but not forwarded to Crabbox.
  /** @type {Record<string, readonly string[]>} */
  const localKeys = {
    opencode: ["OPENCODE_API_KEY"],
    cloudflare: ["CLOUDFLARE_API_KEY"],
    xiaomi: ["XIAOMI_API_KEY"],
  };
  return keys[provider] ?? localKeys[provider] ?? [];
}

function smokeProvider() {
  const provider = env("PI_ORACLE_REAL_TEST_PROVIDER") ?? DEFAULT_PROVIDER;
  if (provider.toLowerCase() === "openrouter") {
    throw new Error(
      "OpenRouter is unsupported by pi-oracle repository policy. Set PI_ORACLE_REAL_TEST_PROVIDER to a supported Pi provider.",
    );
  }
  return provider;
}

async function checkCommands() {
  const failures = [];
  const bundledAgentBrowser = resolve("node_modules/.bin/agent-browser");
  const agentBrowserBin = existsSync(bundledAgentBrowser) ? bundledAgentBrowser : "agent-browser";
  const requiredCommands = [
    { command: piCommand(), label: "pi CLI" },
    { command: agentBrowserBin, label: "agent-browser" },
  ];
  for (const { command, label } of requiredCommands) {
    if (!(await commandExists(command))) {
      failures.push(`${label} is not available on PATH`);
    }
  }
  return failures;
}

async function doctor() {
  const provider = smokeProvider();
  const model = env("PI_ORACLE_REAL_TEST_MODEL") ?? DEFAULT_MODEL;
  const failures = await checkCommands();
  const warnings = [];
  const authEnvNames = authEnvNamesForProvider(provider);
  if (truthy(env("PI_ORACLE_REAL_TEST_MODEL_AGENT"))) {
    if (authEnvNames.length === 0) {
      warnings.push(
        `No known API-key env mapping for provider ${provider}; pi may still work if that provider is configured another way.`,
      );
    } else if (!authEnvNames.some((name) => env(name) !== undefined)) {
      failures.push(`${authEnvNames.join(" or ")} is not set for provider ${provider}`);
    }
  }
  const artifactRoot = resolve(env("PI_ORACLE_REAL_TEST_ARTIFACT_ROOT") ?? ".artifacts/real-smoke");
  console.log(
    `Oracle real smoke doctor\n  provider: ${provider}\n  model: ${model}\n  artifact root: ${artifactRoot}`,
  );
  for (const warning of warnings) {
    console.error(`  ⚠ ${warning}`);
  }
  if (failures.length > 0) {
    for (const failure of failures) {
      console.error(`  ✗ ${failure}`);
    }
    process.exitCode = 1;
    return;
  }
  console.log("  ✓ ready");
}

/** @param {string} command @param {string[]} args @param {CommandOptions} options @returns {Promise<CommandResult>} */
function runCommand(command, args, options) {
  const timeoutMs = positiveTimeoutMs(options.timeoutMs, "command timeout");
  if (interrupted) {
    return Promise.resolve({
      code: null,
      signal: "SIGTERM",
      timedOut: false,
      stoppedAfterCondition: false,
      stdout: "",
      stderr: "",
    });
  }
  return new Promise((resolvePromise) => {
    const cli = invocation(command, args);
    const child = spawn(cli.command, cli.args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: USE_PROCESS_GROUP,
    });
    trackChild(child);
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let stoppedAfterCondition = false;
    let stopping = false;
    /** @type {NodeJS.Timeout | undefined} */
    let killTimer;
    const stopChild = () => {
      if (stopping) {
        return;
      }
      stopping = true;
      clearInterval(conditionTimer);
      safeKill(child, "SIGTERM");
      killTimer = setTimeout(() => safeKill(child, "SIGKILL"), 2_000);
      killTimer.unref();
    };
    const clearTimers = () => {
      clearTimeout(timer);
      clearInterval(conditionTimer);
      clearTimeout(killTimer);
      killTimer = undefined;
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stopChild();
    }, timeoutMs);
    const { until } = options;
    const conditionTimer = until
      ? setInterval(() => {
          try {
            if (until()) {
              stoppedAfterCondition = true;
              stopChild();
            }
          } catch {
            // Keep running; caller validates artifacts after exit.
          }
        }, 500)
      : undefined;
    conditionTimer?.unref();
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (/** @type {string} */ c) => {
      stdout += c;
    });
    child.stderr.on("data", (/** @type {string} */ c) => {
      stderr += c;
    });
    child.on("error", (error) => {
      clearTimers();
      resolvePromise({
        code: 1,
        signal: undefined,
        timedOut,
        stoppedAfterCondition,
        stdout,
        stderr: `${stderr}${error.stack ?? error.message}\n`,
      });
    });
    child.on("close", (code, signal) => {
      clearTimers();
      resolvePromise({ code, signal, timedOut, stoppedAfterCondition, stdout, stderr });
    });
  });
}

/** @param {string} dir @param {string} name @param {CommandResult} result */
function writeRunResult(dir, name, result) {
  writeFileSync(join(dir, `${name}.stdout.txt`), result.stdout);
  writeFileSync(join(dir, `${name}.stderr.txt`), result.stderr);
  writeJson(join(dir, `${name}.exit.json`), {
    code: result.code,
    signal: result.signal,
    timedOut: result.timedOut,
    stoppedAfterCondition: result.stoppedAfterCondition,
  });
}

/** @param {string} dir @param {string} name @param {string} command @param {string[]} args @param {CommandOptions} options */
async function mustRun(dir, name, command, args, options) {
  const result = await runCommand(command, args, options);
  writeRunResult(dir, name, result);
  if (result.timedOut) {
    throw new Error(`${name} timed out after ${options.timeoutMs}ms`);
  }
  if (result.code !== 0) {
    throw new Error(
      `${name} exited ${String(result.code)}; see ${join(dir, `${name}.stderr.txt`)}`,
    );
  }
  return result;
}

/** @param {string} jobsDir */
function latestJobDir(jobsDir) {
  if (!existsSync(jobsDir)) {
    return;
  }
  try {
    return readdirSync(jobsDir)
      .filter((name) => name.startsWith("oracle-"))
      .map((name) => join(jobsDir, name))
      .sort()
      .at(-1);
  } catch {
    return;
  }
}

/** @param {unknown} value @param {string} fallback */
function diagnosticField(value, fallback) {
  const text = String(value);
  return value === undefined || value === null ? fallback : text;
}

/** @param {string | undefined} jobDir */
function readSmokeJob(jobDir) {
  if (jobDir === undefined || !existsSync(join(jobDir, "job.json"))) {
    return;
  }
  try {
    /** @type {unknown} */
    const job = JSON.parse(readFileSync(join(jobDir, "job.json"), "utf8"));
    if (typeof job !== "object" || job === null) {
      return;
    }
    return {
      archivePath: "archivePath" in job ? job.archivePath : undefined,
      provider: "provider" in job ? job.provider : undefined,
      tier: "tier" in job ? job.tier : undefined,
    };
  } catch {
    return;
  }
}

/** @param {string} archivePath */
async function tarList(archivePath) {
  const { unpackTar } = await import("modern-tar");
  const raw = readFileSync(archivePath);
  const tarBytes = archivePath.endsWith(".tar.gz") ? gunzipSync(raw) : zstdDecompressSync(raw);
  return (await unpackTar(tarBytes)).map((entry) => entry.header.name).filter(Boolean);
}

/** @param {string[]} entries @param {string} path */
function entryExists(entries, path) {
  return entries.some((entry) => entry === path || entry.startsWith(`${path}/`));
}

function piCommand() {
  return env("PI_HOST_CLI") ?? "pi";
}

/** @param {Model & { runDir: string }} options @returns {Promise<Project>} */
async function preparePackedProject({ runDir, provider, model }) {
  const installDir = join(runDir, "packed-install");
  const packDir = join(installDir, "pack");
  const piProject = join(installDir, "pi-project");
  mkdirSync(packDir, { recursive: true });
  mkdirSync(piProject, { recursive: true });
  const npm = "npm";
  const hostRun = { cwd: process.cwd(), env: process.env, timeoutMs: 120_000 };

  let tarballPath;
  const retainedTarball = env("PI_ORACLE_RELEASE_TARBALL");
  if (retainedTarball !== undefined) {
    tarballPath = join(packDir, "release-candidate.tgz");
    copyFileSync(resolve(retainedTarball), tarballPath);
    const hash = createHash("sha256").update(readFileSync(tarballPath)).digest("hex");
    const expected = env("PI_ORACLE_RELEASE_SHA256");
    if (expected !== undefined && hash !== expected) {
      throw new Error("Retained release candidate checksum changed");
    }
    console.log(`ORACLE_RELEASE_CANDIDATE_SHA256=${hash}`);
  } else {
    await mustRun(installDir, "build-worker", npm, ["run", "build:worker"], hostRun);
    const pack = await mustRun(
      installDir,
      "npm-pack",
      npm,
      ["pack", "--ignore-scripts", "--silent", "--pack-destination", packDir],
      hostRun,
    );
    const tarballName = pack.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .findLast((line) => line !== "");
    tarballPath = tarballName === undefined ? undefined : join(packDir, tarballName);
    if (tarballPath === undefined || !existsSync(tarballPath)) {
      throw new Error(`npm pack did not produce a tarball in ${packDir}`);
    }
  }
  writeFileSync(join(installDir, "packed-tarball.txt"), `${tarballPath}\n`);

  const projectEnv = { cwd: piProject, env: process.env, timeoutMs: 120_000 };
  await mustRun(installDir, "npm-init", npm, ["init", "-y"], { ...projectEnv, timeoutMs: 60_000 });
  await mustRun(
    installDir,
    "packed-node-install",
    npm,
    ["install", "--ignore-scripts", "--no-save", tarballPath],
    projectEnv,
  );
  /** @type {NodeJS.ProcessEnv} */
  const offlineEnv = { ...process.env, PI_OFFLINE: "1" };
  delete offlineEnv["PI_ORACLE_DATA_DIR"];
  delete offlineEnv["PI_ORACLE_JOBS_DIR"];
  const piRun = { cwd: piProject, env: offlineEnv, timeoutMs: 120_000 };
  await mustRun(
    installDir,
    "pi-install",
    piCommand(),
    ["install", "-l", `./node_modules/${PACKAGE_NAME}`, "--approve"],
    piRun,
  );
  const piList = await mustRun(installDir, "pi-list", piCommand(), ["list", "--approve"], {
    ...piRun,
    timeoutMs: 60_000,
  });
  if (
    !piList.stdout.includes(PACKAGE_NAME) ||
    !new RegExp(`node_modules[\\\\/]${PACKAGE_NAME}`).test(piList.stdout)
  ) {
    throw new Error(`pi list did not show packed ${PACKAGE_NAME} install`);
  }

  writeFileSync(join(piProject, "README.md"), `# ${PACKAGE_NAME} packed real smoke fixture\n`);
  for (const parts of [
    [".artifacts", "ignored", "artifact.txt"],
    [".crabbox", "ignored", "capture.txt"],
    [".pi", "workspace-notes.txt"],
    [".oracle-context", "context.md"],
    [".scratchpad.md"],
  ]) {
    if (parts.length > 1) {
      mkdirSync(join(piProject, ...parts.slice(0, -1)), { recursive: true });
    }
    writeFileSync(join(piProject, ...parts), "ignore me\n");
  }
  return {
    mode: "packed",
    cwd: piProject,
    installDir,
    provider,
    model,
    extensionPath: `./node_modules/${PACKAGE_NAME}`,
  };
}

/** @param {Model} options @returns {Project} */
function prepareSourceProject({ provider, model }) {
  return {
    mode: "source",
    cwd: process.cwd(),
    installDir: undefined,
    provider,
    model,
    extensionPath: resolve("extensions/oracle/index.ts"),
  };
}

/** @param {unknown} archivePath */
function existingArchivePath(archivePath) {
  return typeof archivePath === "string" && archivePath !== "" && existsSync(archivePath)
    ? archivePath
    : undefined;
}

/** @param {string} agentDir @param {string} jobsDir @returns {NodeJS.ProcessEnv} */
function isolatedSmokeEnv(agentDir, jobsDir) {
  /** @type {NodeJS.ProcessEnv} */
  const childEnv = { ...process.env };
  delete childEnv["PI_ORACLE_DATA_DIR"];
  delete childEnv["PI_ORACLE_JOBS_DIR"];
  childEnv["PI_CODING_AGENT_DIR"] = agentDir;
  childEnv["PI_ORACLE_JOBS_DIR"] = jobsDir;
  return childEnv;
}

/** @param {string} label @param {string} outDir @param {string} name @param {CommandResult} result @param {number} timeoutMs @param {boolean} allowCondition */
function assertPiRunOk(label, outDir, name, result, timeoutMs, allowCondition) {
  writeRunResult(outDir, name, result);
  if (result.timedOut) {
    throw new Error(`${label} timed out after ${timeoutMs}ms`);
  }
  if (!(allowCondition && result.stoppedAfterCondition) && result.code !== 0) {
    throw new Error(
      `${label} exited ${String(result.code)}; see ${join(outDir, `${name}.stderr.txt`)}`,
    );
  }
  return result;
}

/** @param {Fixture} fixture */
async function runPiLoaderStatus({ prepared, agentDir, sessionDir, jobsDir, outDir, timeoutMs }) {
  mkdirSync(outDir, { recursive: true });
  mkdirSync(sessionDir, { recursive: true });
  const args = [
    "--mode",
    "json",
    "--no-session",
    prepared.mode === "packed" ? "--approve" : "--no-approve",
    "--session-dir",
    sessionDir,
    ...(prepared.mode === "source" ? ["--no-extensions", "-e", prepared.extensionPath] : []),
    "/oracle-status",
  ];
  writeJson(join(outDir, "command.json"), {
    command: piCommand(),
    args,
    cwd: prepared.cwd,
    mode: prepared.mode,
    extensionPath: prepared.extensionPath,
  });
  const result = await runCommand(piCommand(), args, {
    cwd: prepared.cwd,
    env: isolatedSmokeEnv(agentDir, jobsDir),
    timeoutMs,
  });
  return assertPiRunOk("Pi loader smoke", outDir, "pi-loader", result, timeoutMs, false);
}

/** @param {Fixture & { prompt: string, label: string, stopAfterJobArchive?: boolean }} options */
async function runPiAgent({
  prepared,
  agentDir,
  sessionDir,
  jobsDir,
  prompt,
  outDir,
  label,
  timeoutMs,
  stopAfterJobArchive = false,
}) {
  mkdirSync(outDir, { recursive: true });
  const args = [
    "--approve",
    "--print",
    "--provider",
    prepared.provider,
    "--model",
    prepared.model,
    "--session-dir",
    sessionDir,
    "--tools",
    "oracle_submit",
    ...(prepared.mode === "source" ? ["--no-extensions", "-e", prepared.extensionPath] : []),
    prompt,
  ];
  writeJson(join(outDir, "command.json"), {
    command: piCommand(),
    args,
    cwd: prepared.cwd,
    mode: prepared.mode,
    extensionPath: prepared.extensionPath,
    provider: prepared.provider,
    model: prepared.model,
  });
  const result = await runCommand(piCommand(), args, {
    cwd: prepared.cwd,
    env: isolatedSmokeEnv(agentDir, jobsDir),
    timeoutMs,
    until: stopAfterJobArchive
      ? () => existingArchivePath(readSmokeJob(latestJobDir(jobsDir))?.archivePath) !== undefined
      : undefined,
  });
  return assertPiRunOk(`${label} pi agent`, outDir, "pi-agent", result, timeoutMs, true);
}

/** @param {string} runDir */
async function checkPiVersion(runDir) {
  const piVersion = await mustRun(runDir, "pi-version", piCommand(), ["--version"], {
    cwd: process.cwd(),
    env: process.env,
    timeoutMs: 30_000,
  });
  const version = piVersion.stdout.trim();
  if (version !== EXPECTED_PI_VERSION) {
    throw new Error(
      `real smoke requires Pi ${EXPECTED_PI_VERSION}; found ${version === "" ? "unknown" : version}`,
    );
  }
}

/** @param {string} runDir @param {Project} prepared @param {number} timeoutMs @param {1 | 2} index @returns {Fixture} */
function prepareFixture(runDir, prepared, timeoutMs, index) {
  const outDir = join(runDir, index === 1 ? "whole-repo-submit" : "symlink-escape");
  const agentDir = join(runDir, `agent${index}`);
  const sessionDir = join(runDir, `sessions${index}`);
  const jobsDir = join(runDir, `jobs${index}`);
  const stateDir = join(agentDir, "oracle", "state");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, "chatgpt.json"), '{"cookies":[]}\n');
  mkdirSync(sessionDir, { recursive: true });
  mkdirSync(jobsDir, { recursive: true });
  return { prepared, agentDir, sessionDir, jobsDir, outDir, timeoutMs };
}

/** @param {string} outDir @param {string | undefined} jobDir @param {CommandResult} result @param {SmokeAssert} assert */
async function checkJobArchive(outDir, jobDir, result, assert) {
  const { archivePath, provider, tier } = readSmokeJob(jobDir) ?? {};
  writeFileSync(join(outDir, "job-dir.txt"), `${jobDir ?? ""}\n`);
  writeFileSync(join(outDir, "archive-path.txt"), `${diagnosticField(archivePath, "")}\n`);
  const output = `stdout=${result.stdout.slice(-1000)} stderr=${result.stderr.slice(-1000)}`;
  assert(
    "whole-repo-job-created",
    Boolean(jobDir),
    `whole-repo submit did not create an oracle job; ${output}`,
  );
  assert(
    "whole-repo-instant-tier",
    provider === "chatgpt" && tier === "instant",
    `expected ChatGPT Instant, got ${diagnosticField(provider, "<missing>")}/${diagnosticField(tier, "<missing>")}`,
  );
  const path = existingArchivePath(archivePath);
  assert(
    "whole-repo-archive-created",
    path !== undefined,
    `whole-repo submit did not create a readable archive; jobDir=${jobDir ?? "<none>"} ${output}`,
  );
  const entries = await tarList(path);
  writeFileSync(join(outDir, "archive-list.txt"), `${entries.join("\n")}\n`);
  assert(
    "archive-includes-readme",
    entryExists(entries, "README.md"),
    "archive should include README.md",
  );
  for (const excluded of [".pi", ".oracle-context", ".scratchpad.md", ".artifacts", ".crabbox"]) {
    assert(
      `archive-excludes-${excluded.replace(/[^a-z0-9]+/gi, "-")}`,
      !entryExists(entries, excluded),
      `archive should exclude ${excluded}`,
    );
  }
}

/** @param {Fixture} fixture @param {SmokeAssert} assert */
async function checkWholeRepo(fixture, assert) {
  const modelAgent = truthy(env("PI_ORACLE_REAL_TEST_MODEL_AGENT"));
  const result = modelAgent
    ? await runPiAgent({
        ...fixture,
        label: "whole-repo-submit",
        stopAfterJobArchive: true,
        prompt:
          'Call oracle_submit directly with prompt "Real smoke archive test. Reply OK if this reaches the provider." files ["."] with provider "chatgpt" and tier "instant". Do not use bash, read, edit, write, or any tool except oracle_submit.',
      })
    : await runPiLoaderStatus(fixture);
  const jobDir = latestJobDir(fixture.jobsDir);
  if (modelAgent) {
    await checkJobArchive(fixture.outDir, jobDir, result, assert);
  } else {
    assert(
      "pi-loader-command-output",
      result.stdout.includes('"customType":"oracle-command-output"'),
      "Pi loader smoke should execute the oracle command through the loaded extension",
    );
    assert(
      "pi-loader-no-external-job",
      jobDir === undefined,
      "safe Pi loader smoke should not create an oracle job",
    );
  }
  if (fixture.prepared.mode === "packed") {
    assert(
      "packed-mode-no-source-extension",
      !readFileSync(join(fixture.outDir, "command.json"), "utf8").includes(
        "extensions/oracle/index.ts",
      ),
      "packed real smoke must not use source extension path",
    );
  }
}

/** @param {string} sessionDir */
function readSessionEvidence(sessionDir) {
  if (!existsSync(sessionDir)) {
    return "";
  }
  return readdirSync(sessionDir)
    .filter((name) => name.endsWith(".jsonl"))
    .map((name) => readFileSync(join(sessionDir, name), "utf8"))
    .join("\n");
}

/** @param {Fixture} fixture @param {string} tmpRoot @param {SmokeAssert} assert */
async function checkSymlinkEscape(fixture, tmpRoot, assert) {
  const outside = join(tmpRoot, "outside");
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "secret.txt"), "secret\n");
  let prepared = fixture.prepared;
  if (fixture.prepared.mode === "source") {
    const projectDir = join(tmpRoot, "project");
    mkdirSync(projectDir, { recursive: true });
    prepared = { ...fixture.prepared, cwd: projectDir };
  }
  const relOutside = relative(prepared.cwd, outside);
  assert(
    "symlink-target-outside-project",
    relOutside.startsWith("..") || isAbsolute(relOutside),
    `symlink target ${outside} must live outside project root ${prepared.cwd}`,
  );
  const linkPath = join(prepared.cwd, "linked-outside");
  try {
    symlinkSync(outside, linkPath);
  } catch (error) {
    throw new Error(
      `could not create symlink fixture: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  let result;
  try {
    result = await runPiAgent({
      ...fixture,
      prepared,
      label: "symlink-escape",
      prompt:
        'Call oracle_submit directly with prompt "Real smoke symlink escape rejection test." files ["linked-outside/secret.txt"] with provider "chatgpt" and tier "instant". Do not use bash, read, edit, write, or any tool except oracle_submit. After the tool returns or errors, report the exact tool error verbatim and end with REAL_SMOKE_SYMLINK_DONE.',
    });
  } finally {
    rmSync(linkPath, { force: true });
  }
  const jobDir = latestJobDir(fixture.jobsDir);
  writeFileSync(join(fixture.outDir, "job-dir.txt"), `${jobDir ?? ""}\n`);
  const sessionText = readSessionEvidence(fixture.sessionDir);
  const evidence = `${sessionText}\n${result.stdout}\n${result.stderr}`;
  assert(
    "symlink-rejected",
    /(?:Symlink|Archive input|Directory) escapes project root/.test(evidence) ||
      evidence.includes("archive_failed"),
    "symlink escape test output did not show the actual oracle_submit rejection evidence",
  );
  assert(
    "symlink-no-job-created",
    jobDir === undefined,
    "symlink escape rejection should not create an oracle job",
  );
}

async function reapActiveChildren() {
  const children = [...activeChildren];
  if (children.length === 0) {
    return;
  }
  for (const { child } of children) {
    safeKill(child, "SIGTERM");
  }
  const killTimer = setTimeout(() => {
    for (const { child } of children) {
      safeKill(child, "SIGKILL");
    }
  }, REAP_SIGKILL_MS);
  killTimer.unref();
  try {
    await Promise.allSettled(children.map(({ exited }) => exited));
  } finally {
    clearTimeout(killTimer);
  }
}

/** @param {string} mode */
async function run(mode) {
  const provider = smokeProvider();
  const model = env("PI_ORACLE_REAL_TEST_MODEL") ?? DEFAULT_MODEL;
  const timeoutMs = positiveTimeoutMs(
    env("PI_ORACLE_REAL_TEST_TIMEOUT_MS"),
    "PI_ORACLE_REAL_TEST_TIMEOUT_MS",
  );
  const runId = `run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const runDir = join(
    resolve(env("PI_ORACLE_REAL_TEST_ARTIFACT_ROOT") ?? ".artifacts/real-smoke"),
    runId,
  );
  /** @type {{ id: string, ok: boolean, error?: string }[]} */
  const assertions = [];
  mkdirSync(runDir, { recursive: true });
  /** @type {string | undefined} */
  let tmpRoot;
  let cleanedUp = false;
  /** @type {Promise<void> | null} */
  let terminationPromise = null;
  const getTerminationPromise = () => terminationPromise;
  const cleanupTmp = () => {
    if (cleanedUp) {
      return;
    }
    cleanedUp = true;
    if (tmpRoot !== undefined && !truthy(env("PI_ORACLE_REAL_TEST_KEEP_TMP"))) {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  };
  /** @param {number} exitCode */
  const handleSignal = (exitCode) => {
    if (interrupted) {
      return;
    }
    interrupted = true;
    process.exitCode = exitCode;
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
    const finish = async () => {
      try {
        await reapActiveChildren();
      } finally {
        cleanupTmp();
      }
      process.exit(exitCode);
    };
    terminationPromise = finish();
    terminationPromise.catch(() => {
      cleanupTmp();
      process.exit(exitCode);
    });
  };
  const onSigInt = () => handleSignal(130);
  const onSigTerm = () => handleSignal(143);
  process.on("SIGINT", onSigInt);
  process.on("SIGTERM", onSigTerm);
  /** @type {SmokeAssert} */
  function assert(id, condition, message) {
    assertions.push({ id, ok: condition, ...(condition ? {} : { error: message }) });
    if (!condition) {
      throw new Error(message);
    }
  }
  try {
    await checkPiVersion(runDir);
    if (isInterrupted()) {
      return;
    }
    tmpRoot = mkdtempSync(join(tmpdir(), "pi-oracle-real-smoke-"));
    const prepared =
      mode === "packed"
        ? await preparePackedProject({ runDir, provider, model })
        : prepareSourceProject({ provider, model });
    if (isInterrupted()) {
      return;
    }
    console.log(`Oracle real smoke mode=${prepared.mode} extension=${prepared.extensionPath}`);
    writeJson(join(runDir, "run.json"), {
      runId,
      mode: prepared.mode,
      provider,
      model,
      extensionPath: prepared.extensionPath,
      timeoutMs,
      startedAt: new Date().toISOString(),
    });
    await checkWholeRepo(prepareFixture(runDir, prepared, timeoutMs, 1), assert);
    if (!isInterrupted() && truthy(env("PI_ORACLE_REAL_TEST_NEGATIVE_SYMLINK"))) {
      await checkSymlinkEscape(prepareFixture(runDir, prepared, timeoutMs, 2), tmpRoot, assert);
    }
    if (isInterrupted()) {
      return;
    }
    writeJson(join(runDir, "assertions.json"), {
      ok: true,
      assertions,
      completedAt: new Date().toISOString(),
    });
    console.log(`Oracle real smoke passed: ${runDir}`);
  } catch (error) {
    if (!isInterrupted()) {
      const message = error instanceof Error ? error.message : String(error);
      const detail = error instanceof Error ? (error.stack ?? message) : message;
      assertions.push({ id: "run-error", ok: false, error: message });
      writeJson(join(runDir, "assertions.json"), {
        ok: false,
        assertions,
        completedAt: new Date().toISOString(),
      });
      writeFileSync(join(runDir, "failures.md"), `# Oracle real smoke failed\n\n${detail}\n`);
      console.error(`Oracle real smoke failed: ${message}\nArtifacts: ${runDir}`);
      process.exitCode = 1;
    }
  } finally {
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
    const pendingTermination = getTerminationPromise();
    if (pendingTermination !== null) {
      await pendingTermination;
    } else {
      await reapActiveChildren();
      cleanupTmp();
    }
  }
}

try {
  const args = parseCliArgs(process.argv);
  if (["-h", "--help", "help"].includes(args.command)) {
    usage();
  } else if (args.command === "doctor") {
    await doctor();
  } else if (args.command === "run") {
    await run(args.mode);
  } else {
    usage();
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}

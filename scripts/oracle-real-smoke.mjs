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
import { join, resolve } from "node:path";
import { gunzipSync, zstdDecompressSync } from "node:zlib";
import config from "../platform-smoke.config.mjs";

const DEFAULT_PROVIDER = config.realSmoke.defaultProvider;
const DEFAULT_MODEL = config.realSmoke.defaultModel;
const DEFAULT_TIMEOUT_MS = 180_000;
const EXPECTED_PI_VERSION =
  process.env.PI_COMPAT_EXPECTED_VERSION ??
  (await import("../package.json", { with: { type: "json" } })).default.devDependencies[
    "@earendil-works/pi-coding-agent"
  ];
const PACKAGE_NAME = "pi-oracle";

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
`);
}

/** @param {string[]} argv */
function parseArgs(argv) {
  const args = { command: argv[2] ?? "run", mode: "packed" };
  for (let i = 3; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--mode" && next !== undefined && next !== "") {
      args.mode = next;
      i += 1;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      args.command = "help";
    } else {
      throw new Error(`unknown argument: ${String(arg)}`);
    }
  }
  if (!["packed", "source"].includes(args.mode)) {
    throw new Error(`unknown mode: ${args.mode}`);
  }
  return args;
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

/**
 * @param {string | number | undefined} value
 * @param {string} label
 */
function positiveTimeoutMs(value, label) {
  const timeoutMs = Number(value ?? DEFAULT_TIMEOUT_MS);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`${label} must be a finite positive millisecond value`);
  }
  return timeoutMs;
}

/**
 * @param {string} command
 * @param {string[]} args
 */
function invocation(command, args) {
  const selectedCli = command === piCommand() ? env("PI_HOST_CLI") : undefined;
  return selectedCli === undefined
    ? { command, args }
    : { command: process.execPath, args: [selectedCli, ...args] };
}

/**
 * @param {string} command
 * @returns {Promise<boolean>}
 */
function commandExists(command) {
  return new Promise((resolvePromise) => {
    const cli = invocation(command, ["--version"]);
    const child = spawn(cli.command, cli.args, {
      stdio: "ignore",
    });
    child.on("error", () => resolvePromise(false));
    child.on("exit", (code) => resolvePromise(code === 0 || code === 1));
  });
}

/** @param {string} provider */
function apiKeyNameForProvider(provider) {
  /** @type {Record<string, readonly string[]>} */
  const keys = config.realSmoke.authEnvByProvider;
  // The remaining keys are checked locally but not forwarded to Crabbox.
  /** @type {Record<string, string>} */
  const localKeys = {
    opencode: "OPENCODE_API_KEY",
    cloudflare: "CLOUDFLARE_API_KEY",
    xiaomi: "XIAOMI_API_KEY",
  };
  return keys[provider]?.[0] ?? localKeys[provider];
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
  const keyName = apiKeyNameForProvider(provider);
  if (truthy(env("PI_ORACLE_REAL_TEST_MODEL_AGENT"))) {
    if (keyName === undefined) {
      warnings.push(
        `No known API-key env mapping for provider ${provider}; pi may still work if that provider is configured another way.`,
      );
    } else if (env(keyName) === undefined) {
      failures.push(`${keyName} is not set for provider ${provider}`);
    }
  }

  console.log("Oracle real smoke doctor");
  console.log(`  provider: ${provider}`);
  console.log(`  model: ${model}`);
  console.log(
    `  artifact root: ${resolve(env("PI_ORACLE_REAL_TEST_ARTIFACT_ROOT") ?? ".artifacts/real-smoke")}`,
  );
  for (const warning of warnings) {
    console.log(`  ⚠ ${warning}`);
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

/**
 * @param {string} command
 * @param {string[]} args
 * @param {CommandOptions} options
 * @returns {Promise<CommandResult>}
 */
function runCommand(command, args, options) {
  const timeoutMs = positiveTimeoutMs(options.timeoutMs, "command timeout");
  return new Promise((resolvePromise) => {
    const cli = invocation(command, args);
    const child = spawn(cli.command, cli.args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let stoppedAfterCondition = false;
    const stopChild = () => {
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 2_000).unref();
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
            // Keep the command running; the caller validates artifacts after exit.
          }
        }, 500)
      : undefined;
    conditionTimer?.unref();
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (/** @type {string} */ chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (/** @type {string} */ chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      if (conditionTimer) {
        clearInterval(conditionTimer);
      }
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
      clearTimeout(timer);
      if (conditionTimer) {
        clearInterval(conditionTimer);
      }
      resolvePromise({ code, signal, timedOut, stoppedAfterCondition, stdout, stderr });
    });
  });
}

/**
 * @param {string} dir
 * @param {string} name
 * @param {CommandResult} result
 */
function writeRunResult(dir, name, result) {
  writeFileSync(join(dir, `${name}.stdout.txt`), result.stdout);
  writeFileSync(join(dir, `${name}.stderr.txt`), result.stderr);
  writeFileSync(
    join(dir, `${name}.exit.json`),
    `${JSON.stringify({ code: result.code, signal: result.signal, timedOut: result.timedOut, stoppedAfterCondition: result.stoppedAfterCondition }, null, 2)}\n`,
  );
}

/**
 * @param {string} dir
 * @param {string} name
 * @param {string} command
 * @param {string[]} args
 * @param {CommandOptions} options
 */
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
  let names;
  try {
    names = readdirSync(jobsDir);
  } catch {
    return;
  }
  const candidates = names
    .filter((name) => name.startsWith("oracle-"))
    .map((name) => join(jobsDir, name));
  candidates.sort();
  return candidates.at(-1);
}

/**
 * @param {unknown} value
 * @param {string} fallback
 */
function diagnosticField(value, fallback) {
  // Preserve the original interpolation of malformed job fields in smoke artifacts.
  const text = String(value);
  return value === undefined || value === null ? fallback : text;
}

/** @param {string | undefined} jobDir */
function readSmokeJob(jobDir) {
  if (jobDir === undefined) {
    return;
  }
  const jobJsonPath = join(jobDir, "job.json");
  if (!existsSync(jobJsonPath)) {
    return;
  }
  try {
    /** @type {unknown} */
    const job = JSON.parse(readFileSync(jobJsonPath, "utf8"));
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
  const entries = await unpackTar(tarBytes);
  return entries.map((entry) => entry.header.name).filter(Boolean);
}

/**
 * @param {string[]} entries
 * @param {string} path
 */
function entryExists(entries, path) {
  return entries.some((entry) => entry === path || entry.startsWith(`${path}/`));
}

function piCommand() {
  return env("PI_HOST_CLI") ?? "pi";
}

/**
 * @param {Model & { runDir: string }} options
 * @returns {Promise<Project>}
 */
async function preparePackedProject({ runDir, provider, model }) {
  const installDir = join(runDir, "packed-install");
  const packDir = join(installDir, "pack");
  const piProject = join(installDir, "pi-project");
  mkdirSync(packDir, { recursive: true });
  mkdirSync(piProject, { recursive: true });
  const npm = "npm";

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
    const pack = await mustRun(
      installDir,
      "npm-pack",
      npm,
      ["pack", "--silent", "--pack-destination", packDir],
      {
        cwd: process.cwd(),
        env: process.env,
        timeoutMs: 120_000,
      },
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

  await mustRun(installDir, "npm-init", npm, ["init", "-y"], {
    cwd: piProject,
    env: process.env,
    timeoutMs: 60_000,
  });
  await mustRun(installDir, "packed-node-install", npm, ["install", "--no-save", tarballPath], {
    cwd: piProject,
    env: process.env,
    timeoutMs: 120_000,
  });
  await mustRun(
    installDir,
    "pi-install",
    piCommand(),
    ["install", "-l", `./node_modules/${PACKAGE_NAME}`, "--approve"],
    {
      cwd: piProject,
      env: { ...process.env, PI_OFFLINE: "1" },
      timeoutMs: 120_000,
    },
  );
  const piList = await mustRun(installDir, "pi-list", piCommand(), ["list", "--approve"], {
    cwd: piProject,
    env: { ...process.env, PI_OFFLINE: "1" },
    timeoutMs: 60_000,
  });
  if (
    !piList.stdout.includes(PACKAGE_NAME) ||
    !new RegExp(`node_modules[\\\\/]${PACKAGE_NAME}`).test(piList.stdout)
  ) {
    throw new Error(`pi list did not show packed ${PACKAGE_NAME} install`);
  }

  writeFileSync(join(piProject, "README.md"), `# ${PACKAGE_NAME} packed real smoke fixture\n`);
  mkdirSync(join(piProject, ".artifacts", "ignored"), { recursive: true });
  writeFileSync(join(piProject, ".artifacts", "ignored", "artifact.txt"), "ignore me\n");
  mkdirSync(join(piProject, ".crabbox", "ignored"), { recursive: true });
  writeFileSync(join(piProject, ".crabbox", "ignored", "capture.txt"), "ignore me\n");
  mkdirSync(join(piProject, ".pi"), { recursive: true });
  writeFileSync(join(piProject, ".pi", "workspace-notes.txt"), "ignore me\n");
  mkdirSync(join(piProject, ".oracle-context"), { recursive: true });
  writeFileSync(join(piProject, ".oracle-context", "context.md"), "ignore me\n");
  writeFileSync(join(piProject, ".scratchpad.md"), "ignore me\n");

  return {
    mode: "packed",
    cwd: piProject,
    installDir,
    provider,
    model,
    extensionPath: `./node_modules/${PACKAGE_NAME}`,
  };
}

/**
 * @param {Model} options
 * @returns {Project}
 */
function prepareSourceProject({ provider, model }) {
  const extensionPath = resolve("extensions/oracle/index.ts");
  return {
    mode: "source",
    cwd: process.cwd(),
    installDir: undefined,
    provider,
    model,
    extensionPath,
  };
}

/** @param {unknown} archivePath */
function existingArchivePath(archivePath) {
  return typeof archivePath === "string" && archivePath !== "" && existsSync(archivePath)
    ? archivePath
    : undefined;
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
  ];
  if (prepared.mode === "source") {
    args.push("--no-extensions", "-e", prepared.extensionPath);
  }
  args.push("/oracle-status");
  writeFileSync(
    join(outDir, "command.json"),
    `${JSON.stringify({ command: piCommand(), args, cwd: prepared.cwd, mode: prepared.mode, extensionPath: prepared.extensionPath }, null, 2)}\n`,
  );
  const result = await runCommand(piCommand(), args, {
    cwd: prepared.cwd,
    env: {
      ...process.env,
      PI_CODING_AGENT_DIR: agentDir,
      PI_ORACLE_JOBS_DIR: jobsDir,
    },
    timeoutMs,
  });
  writeRunResult(outDir, "pi-loader", result);
  if (result.timedOut) {
    throw new Error(`Pi loader smoke timed out after ${timeoutMs}ms`);
  }
  if (result.code !== 0) {
    throw new Error(
      `Pi loader smoke exited ${String(result.code)}; see ${join(outDir, "pi-loader.stderr.txt")}`,
    );
  }
  return result;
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
  ];
  if (prepared.mode === "source") {
    args.push("--no-extensions", "-e", prepared.extensionPath);
  }
  args.push(prompt);

  writeFileSync(
    join(outDir, "command.json"),
    `${JSON.stringify({ command: piCommand(), args, cwd: prepared.cwd, mode: prepared.mode, extensionPath: prepared.extensionPath, provider: prepared.provider, model: prepared.model }, null, 2)}\n`,
  );
  const result = await runCommand(piCommand(), args, {
    cwd: prepared.cwd,
    env: {
      ...process.env,
      PI_CODING_AGENT_DIR: agentDir,
      PI_ORACLE_JOBS_DIR: jobsDir,
    },
    timeoutMs,
    until: stopAfterJobArchive
      ? () => existingArchivePath(readSmokeJob(latestJobDir(jobsDir))?.archivePath) !== undefined
      : undefined,
  });
  writeRunResult(outDir, "pi-agent", result);
  if (result.timedOut) {
    throw new Error(`${label} pi agent timed out after ${timeoutMs}ms`);
  }
  if (!result.stoppedAfterCondition && result.code !== 0) {
    throw new Error(
      `${label} pi agent exited ${String(result.code)}; see ${join(outDir, "pi-agent.stderr.txt")}`,
    );
  }
  return result;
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

/**
 * @param {string} runDir
 * @param {Project} prepared
 * @param {number} timeoutMs
 * @param {1 | 2} index
 * @returns {Fixture}
 */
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

/**
 * @param {string} outDir
 * @param {string | undefined} jobDir
 * @param {CommandResult} result
 * @param {SmokeAssert} assert
 */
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

/**
 * @param {Fixture} fixture
 * @param {SmokeAssert} assert
 */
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

/**
 * @param {Fixture} fixture
 * @param {string} tmpRoot
 * @param {SmokeAssert} assert
 */
async function checkSymlinkEscape(fixture, tmpRoot, assert) {
  const outside = join(tmpRoot, "outside");
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "secret.txt"), "secret\n");
  const prepared =
    fixture.prepared.mode === "source" ? { ...fixture.prepared, cwd: tmpRoot } : fixture.prepared;
  const linkPath = join(prepared.cwd, "linked-outside");
  try {
    symlinkSync(outside, linkPath);
  } catch (error) {
    throw new Error(
      `could not create symlink fixture: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  const result = await runPiAgent({
    ...fixture,
    prepared,
    label: "symlink-escape",
    prompt:
      'Call oracle_submit directly with prompt "Real smoke symlink escape rejection test." files ["linked-outside/secret.txt"] with provider "chatgpt" and tier "instant". Do not use bash, read, edit, write, or any tool except oracle_submit. The expected result is rejection because the file resolves outside the project. After the tool returns or errors, answer with one concise sentence starting with REAL_SMOKE_SYMLINK_DONE.',
  });
  const jobDir = latestJobDir(fixture.jobsDir);
  writeFileSync(join(fixture.outDir, "job-dir.txt"), `${jobDir ?? ""}\n`);
  const output = `${result.stdout}\n${result.stderr}`;
  assert(
    "symlink-rejected",
    output.includes("escapes project root") || output.includes("archive_failed"),
    "symlink escape test output did not show the actual oracle_submit rejection evidence",
  );
  assert(
    "symlink-no-job-created",
    jobDir === undefined,
    "symlink escape rejection should not create an oracle job",
  );
}

/** @param {string} mode */
async function run(mode) {
  const provider = smokeProvider();
  const model = env("PI_ORACLE_REAL_TEST_MODEL") ?? DEFAULT_MODEL;
  const timeoutMs = positiveTimeoutMs(
    env("PI_ORACLE_REAL_TEST_TIMEOUT_MS"),
    "PI_ORACLE_REAL_TEST_TIMEOUT_MS",
  );
  const artifactRoot = resolve(env("PI_ORACLE_REAL_TEST_ARTIFACT_ROOT") ?? ".artifacts/real-smoke");
  const runId = `run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const runDir = join(artifactRoot, runId);
  /** @type {{ id: string, ok: boolean, error?: string }[]} */
  const assertions = [];

  mkdirSync(runDir, { recursive: true });
  await checkPiVersion(runDir);
  const tmpRoot = mkdtempSync(join(tmpdir(), "pi-oracle-real-smoke-"));

  /** @type {SmokeAssert} */
  function assert(id, condition, message) {
    assertions.push({ id, ok: condition, ...(condition ? {} : { error: message }) });
    if (!condition) {
      throw new Error(message);
    }
  }

  try {
    const prepared =
      mode === "packed"
        ? await preparePackedProject({ runDir, provider, model })
        : prepareSourceProject({ provider, model });
    console.log(`Oracle real smoke mode=${prepared.mode} extension=${prepared.extensionPath}`);
    writeFileSync(
      join(runDir, "run.json"),
      `${JSON.stringify({ runId, mode: prepared.mode, provider, model, extensionPath: prepared.extensionPath, timeoutMs, startedAt: new Date().toISOString() }, null, 2)}\n`,
    );

    await checkWholeRepo(prepareFixture(runDir, prepared, timeoutMs, 1), assert);
    if (truthy(env("PI_ORACLE_REAL_TEST_NEGATIVE_SYMLINK"))) {
      await checkSymlinkEscape(prepareFixture(runDir, prepared, timeoutMs, 2), tmpRoot, assert);
    }

    writeFileSync(
      join(runDir, "assertions.json"),
      `${JSON.stringify({ ok: true, assertions, completedAt: new Date().toISOString() }, null, 2)}\n`,
    );
    console.log(`Oracle real smoke passed: ${runDir}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const detail = error instanceof Error ? (error.stack ?? message) : message;
    assertions.push({ id: "run-error", ok: false, error: message });
    writeFileSync(
      join(runDir, "assertions.json"),
      `${JSON.stringify({ ok: false, assertions, completedAt: new Date().toISOString() }, null, 2)}\n`,
    );
    writeFileSync(join(runDir, "failures.md"), `# Oracle real smoke failed\n\n${detail}\n`);
    console.error(`Oracle real smoke failed: ${message}`);
    console.error(`Artifacts: ${runDir}`);
    process.exitCode = 1;
  } finally {
    if (!truthy(env("PI_ORACLE_REAL_TEST_KEEP_TMP"))) {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  }
}

try {
  const args = parseArgs(process.argv);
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

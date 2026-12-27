import { execFile } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import {
  agentBrowserLaunchConfig,
  createPrivateHeaderConfig,
  isCrossPlatformCaCertCommand,
  trimmedString,
} from "./browser-config.ts";
import { browserTiming } from "./browser-timing.ts";
import { isRecord } from "./config.ts";

export {
  agentBrowserEnv,
  hasTrustedAgentBrowserCaCert,
  resolveAuthProfileDir,
  scrubBrowserSubprocessEnv,
  type BrowserConfigOptions,
} from "./browser-config.ts";

const require = createRequire(import.meta.url);
const DEFAULT_COMMAND_TIMEOUT_MS = 60_000;
const INSTALL_COMMAND_TIMEOUT_MS = 300_000;

export interface AgentBrowserCommand {
  command: string;
  prefixArgs: string[];
  source: "env" | "bundled-native" | "bundled-js" | "path";
}

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface ExecOptions {
  timeoutMs?: number;
  cwd?: string;
  signal?: AbortSignal | undefined;
  allowFailure?: boolean;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

export interface BrowserLaunchOptions {
  statePath?: string | undefined;
  profileDir?: string;
  headed?: boolean;
  userAgent?: string | undefined;
  executablePath?: string | undefined;
  args?: string[];
  idleTimeout?: string;
}

let cachedCommand: AgentBrowserCommand | undefined;

function isExecutableFile(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function reportsGlibc(): boolean {
  // Some runtimes omit diagnostic reports; Node's types omit excludeNetwork.
  const host: { report?: { excludeNetwork?: boolean; getReport?: () => object } } = process;
  const { report } = host;
  if (report) {
    report.excludeNetwork = true;
  }
  const data = report?.getReport?.();
  return isRecord(data) && isRecord(data.header) && Boolean(data.header.glibcVersionRuntime);
}

function linuxLibc(arch: "arm64" | "x64"): "gnu" | "musl" {
  try {
    if (reportsGlibc()) {
      return "gnu";
    }
    const loaderArch = arch === "arm64" ? "aarch64" : "x86_64";
    return existsSync(`/lib/ld-musl-${loaderArch}.so.1`) ? "musl" : "gnu";
  } catch {
    return "gnu";
  }
}

function platformNativePackage(): { packageName: string; binaryName: string } | undefined {
  if (process.platform === "win32" && process.arch === "x64") {
    return { packageName: "@agent-browser/cli-win32-x64-msvc", binaryName: "agent-browser.exe" };
  }
  if (process.platform === "darwin" && process.arch === "arm64") {
    return { packageName: "@agent-browser/cli-darwin-arm64", binaryName: "agent-browser" };
  }
  if (process.platform === "linux" && (process.arch === "arm64" || process.arch === "x64")) {
    return {
      packageName: `@agent-browser/cli-linux-${process.arch}-${linuxLibc(process.arch)}`,
      binaryName: "agent-browser",
    };
  }
  return undefined;
}

export function resolveAgentBrowserCommand(): AgentBrowserCommand {
  const override = trimmedString(process.env.PI_ORACLE_AGENT_BROWSER_BIN);
  if (override !== undefined) {
    if ((override.includes("/") || override.includes("\\")) && /\.(?:m|c)?js$/iu.test(override)) {
      return { command: process.execPath, prefixArgs: [override], source: "env" };
    }
    return { command: override, prefixArgs: [], source: "env" };
  }
  cachedCommand ??= bundledAgentBrowserCommand();
  return cachedCommand;
}

function bundledAgentBrowserCommand(): AgentBrowserCommand {
  const nativePkg = platformNativePackage();
  if (nativePkg) {
    try {
      const pkgJsonPath = require.resolve(`${nativePkg.packageName}/package.json`);
      const binaryPath = join(dirname(pkgJsonPath), "bin", nativePkg.binaryName);
      if (existsSync(binaryPath) && isExecutableFile(binaryPath)) {
        return { command: binaryPath, prefixArgs: [], source: "bundled-native" };
      }
    } catch {
      // Optional native package unavailable; fall back to bundled JS launcher.
    }
  }

  try {
    const launcherPath = require.resolve("agent-browser/bin/agent-browser.js");
    if (existsSync(launcherPath)) {
      return {
        command: process.execPath,
        prefixArgs: [launcherPath],
        source: "bundled-js",
      };
    }
  } catch {
    // Fall back to PATH lookup if package resolution fails in unusual runtimes.
  }

  return {
    command: process.platform === "win32" ? "agent-browser.exe" : "agent-browser",
    prefixArgs: [],
    source: "path",
  };
}

export function resetAgentBrowserCommandCache(): void {
  cachedCommand = undefined;
}

export async function runAgentBrowser(
  args: string[],
  options: ExecOptions = {},
): Promise<ExecResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  const deadline = performance.now() + timeoutMs;
  const timeoutSignal = AbortSignal.timeout(Math.ceil(timeoutMs));
  const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
  const remainingMs = () => {
    if (options.signal?.aborted === true) {
      throw new Error(`agent-browser aborted (${args[0] ?? "command"})`);
    }
    const remaining = deadline - performance.now();
    if (timeoutSignal.aborted || remaining <= 0) {
      throw new Error(
        `agent-browser timed out after ${timeoutMs}ms (${args.slice(0, 3).join(" ")})`,
      );
    }
    return Math.ceil(remaining);
  };

  remainingMs();
  const { command, prefixArgs } = resolveAgentBrowserCommand();
  const effectivePlatform = options.platform ?? process.platform;
  const { env, extraArgs, headers } = agentBrowserLaunchConfig(options.env ?? process.env, args, {
    stripCaCert: effectivePlatform !== "linux" && !isCrossPlatformCaCertCommand(args),
    platform: effectivePlatform,
  });
  const headerConfig = headers === undefined ? undefined : await createPrivateHeaderConfig(headers);
  if (headerConfig) {
    env.AGENT_BROWSER_CONFIG = headerConfig.path;
  }

  return new Promise<ExecResult>((resolvePromise, rejectPromise) => {
    remainingMs();
    let settled = false;
    let killEscalation: NodeJS.Timeout | undefined;

    const child = execFile(
      command,
      [...prefixArgs, ...extraArgs, ...args],
      {
        cwd: options.cwd,
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
        env,
      },
      (error, stdout, stderr) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();

        try {
          remainingMs();
        } catch (deadlineError) {
          rejectPromise(deadlineError);
          return;
        }
        if (!error) {
          resolvePromise({ code: 0, stdout, stderr });
          return;
        }
        if (typeof error.code === "number") {
          if (options.allowFailure === true) {
            resolvePromise({ code: error.code, stdout, stderr });
            return;
          }
          const detail = (stderr !== "" ? stderr : stdout).trim().slice(0, 500);
          rejectPromise(
            new Error(
              `agent-browser exited ${error.code} (${args.slice(0, 3).join(" ")})${detail !== "" ? `: ${detail}` : ""}`,
            ),
          );
          return;
        }
        rejectPromise(new Error(`Failed to execute agent-browser (${command}): ${error.message}`));
      },
    );

    // Close stdin immediately so stdin-reading commands receive EOF instead of hanging.
    child.stdin?.end();

    const terminateChild = () => {
      if (child.exitCode !== null || child.signalCode !== null) {
        return;
      }
      child.kill("SIGTERM");
      killEscalation = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
      }, browserTiming.sigkillEscalationMs);
      killEscalation.unref();
    };

    signal.addEventListener("abort", terminateChild, { once: true });

    const cleanup = () => {
      if (killEscalation) {
        clearTimeout(killEscalation);
      }
      signal.removeEventListener("abort", terminateChild);
    };
  }).finally(() => headerConfig?.dispose());
}

export function parseEvalOutput(rawStdout: string): unknown {
  const trimmed = rawStdout.trim();
  if (trimmed === "" || trimmed === "undefined") {
    return undefined;
  }
  const parsed: unknown = JSON.parse(trimmed);
  if (typeof parsed === "string" && (parsed.startsWith("{") || parsed.startsWith("["))) {
    try {
      return JSON.parse(parsed);
    } catch {
      return parsed;
    }
  }
  return parsed;
}

function doctorHasChrome(doctor: ExecResult): boolean {
  let report: unknown;
  try {
    report = JSON.parse(doctor.stdout);
  } catch {
    return doctor.code === 0;
  }
  // A null report or check is unreadable, like a non-JSON doctor response.
  if (report === null) {
    return doctor.code === 0;
  }
  if (!isRecord(report) || !Array.isArray(report.checks)) {
    return false;
  }
  const checks: unknown[] = report.checks;
  for (const check of checks) {
    if (check === null) {
      return doctor.code === 0;
    }
    if (isRecord(check) && check.id === "chrome.installed" && check.status === "pass") {
      return true;
    }
  }
  return false;
}

export async function ensureChromeInstalled(
  options: { autoInstall?: boolean; signal?: AbortSignal | undefined } = {},
): Promise<void> {
  const doctor = await runAgentBrowser(["doctor", "--json"], {
    allowFailure: true,
    signal: options.signal,
  });
  if (doctorHasChrome(doctor)) {
    return;
  }

  if (options.autoInstall === false) {
    throw new Error(
      "No local Chrome/Chromium browser found. Run `agent-browser install` or set browser.executablePath.",
    );
  }

  await runAgentBrowser(["install"], {
    signal: options.signal,
    timeoutMs: INSTALL_COMMAND_TIMEOUT_MS,
  });
}

export class BrowserSession {
  readonly sessionName: string;
  private readonly launchArgs: string[];

  constructor(sessionName: string, launch: BrowserLaunchOptions = {}) {
    this.sessionName = sessionName;
    const args: string[] = ["--session", sessionName];
    const addOption = (flag: string, value: string | undefined) => {
      if (value !== undefined && value !== "") {
        args.push(flag, value);
      }
    };
    addOption("--state", launch.statePath);
    addOption("--profile", launch.profileDir);
    if (launch.headed === true) {
      args.push("--headed");
    }
    addOption("--user-agent", launch.userAgent);
    addOption("--executable-path", launch.executablePath);
    if (launch.args && launch.args.length > 0) {
      args.push("--args", launch.args.join(","));
    }
    addOption("--idle-timeout", launch.idleTimeout);
    this.launchArgs = args;
  }

  private sessionArgs(): string[] {
    return ["--session", this.sessionName];
  }

  async open(url: string, opts?: ExecOptions): Promise<string> {
    const res = await runAgentBrowser([...this.launchArgs, "open", url], opts);
    return res.stdout;
  }

  async getUrl(opts?: ExecOptions): Promise<string> {
    const res = await runAgentBrowser([...this.sessionArgs(), "get", "url"], opts);
    return res.stdout.trim();
  }

  async snapshot(opts?: ExecOptions): Promise<string> {
    const res = await runAgentBrowser([...this.sessionArgs(), "snapshot", "-i"], opts);
    return res.stdout;
  }

  async evalRaw(js: string, opts?: ExecOptions): Promise<string> {
    const res = await runAgentBrowser([...this.sessionArgs(), "eval", js], opts);
    return res.stdout.trim();
  }

  async evalJson(js: string, opts?: ExecOptions): Promise<unknown> {
    const raw = await this.evalRaw(js, opts);
    return parseEvalOutput(raw);
  }

  async evalDecoded<T>(js: string, decode: (value: unknown) => T, opts?: ExecOptions): Promise<T> {
    return decode(await this.evalJson(js, opts));
  }

  async click(selector: string, opts?: ExecOptions): Promise<void> {
    await runAgentBrowser([...this.sessionArgs(), "click", selector], opts);
  }

  async hover(selector: string, opts?: ExecOptions): Promise<void> {
    await runAgentBrowser([...this.sessionArgs(), "hover", selector], opts);
  }

  async fill(selector: string, text: string, opts?: ExecOptions): Promise<void> {
    await runAgentBrowser([...this.sessionArgs(), "fill", selector, text], opts);
  }

  async fillRole(role: string, name: string, text: string, opts?: ExecOptions): Promise<void> {
    await runAgentBrowser(
      [...this.sessionArgs(), "find", "role", role, "fill", "--name", name, text],
      opts,
    );
  }

  async clickRole(role: string, name: string, opts?: ExecOptions): Promise<void> {
    await runAgentBrowser(
      [...this.sessionArgs(), "find", "role", role, "click", "--name", name],
      opts,
    );
  }

  async press(key: string, opts?: ExecOptions): Promise<void> {
    await runAgentBrowser([...this.sessionArgs(), "press", key], opts);
  }

  async upload(selector: string, filePath: string, opts?: ExecOptions): Promise<void> {
    await runAgentBrowser([...this.sessionArgs(), "upload", selector, filePath], opts);
  }

  async download(selector: string, destPath: string, opts?: ExecOptions): Promise<void> {
    await runAgentBrowser([...this.sessionArgs(), "download", selector, destPath], opts);
  }

  async stateSave(destPath: string, opts?: ExecOptions): Promise<void> {
    await runAgentBrowser([...this.sessionArgs(), "state", "save", destPath], opts);
  }

  async close(): Promise<void> {
    await runAgentBrowser([...this.sessionArgs(), "close"], { allowFailure: true });
  }
}

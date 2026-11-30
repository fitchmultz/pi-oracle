import { execFile } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

const require = createRequire(import.meta.url);
const execFileAsync = promisify(execFile);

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
  signal?: AbortSignal;
  allowFailure?: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface BrowserLaunchOptions {
  statePath?: string;
  profileDir?: string;
  headed?: boolean;
  userAgent?: string;
  executablePath?: string;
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

function platformNativePackage(): { packageName: string; binaryName: string } | undefined {
  if (process.platform === "darwin" && process.arch === "arm64") {
    return { packageName: "@agent-browser/cli-darwin-arm64", binaryName: "agent-browser" };
  }
  if (process.platform === "darwin" && process.arch === "x64") {
    return { packageName: "@agent-browser/cli-darwin-x64", binaryName: "agent-browser" };
  }
  if (process.platform === "linux") {
    const archKey = process.arch === "arm64" ? "arm64" : process.arch === "x64" ? "x64" : undefined;
    if (!archKey) return undefined;
    let libc: "gnu" | "musl" = "gnu";
    try {
      const procReport = process.report as {
        excludeNetwork?: boolean;
        getReport?: () => { header?: { glibcVersionRuntime?: string } };
      } | undefined;
      if (procReport) procReport.excludeNetwork = true;
      const report = procReport?.getReport?.();
      if (!report?.header?.glibcVersionRuntime) {
        const loaderArch = archKey === "arm64" ? "aarch64" : "x86_64";
        libc = existsSync(`/lib/ld-musl-${loaderArch}.so.1`) ? "musl" : "gnu";
      }
    } catch {
      libc = "gnu";
    }
    return { packageName: `@agent-browser/cli-linux-${archKey}-${libc}`, binaryName: "agent-browser" };
  }
  return undefined;
}

export function resolveAgentBrowserCommand(): AgentBrowserCommand {
  const override = process.env.PI_ORACLE_AGENT_BROWSER_BIN?.trim() || process.env.AGENT_BROWSER_PATH?.trim();
  if (override) {
    return { command: override, prefixArgs: [], source: "env" };
  }
  if (cachedCommand) return cachedCommand;

  const nativePkg = platformNativePackage();
  if (nativePkg) {
    try {
      const pkgJsonPath = require.resolve(`${nativePkg.packageName}/package.json`);
      const binaryPath = join(dirname(pkgJsonPath), "bin", nativePkg.binaryName);
      if (existsSync(binaryPath) && isExecutableFile(binaryPath)) {
        cachedCommand = { command: binaryPath, prefixArgs: [], source: "bundled-native" };
        return cachedCommand;
      }
    } catch {
      // Optional native package unavailable; fall back to bundled JS launcher.
    }
  }

  try {
    const launcherPath = require.resolve("agent-browser/bin/agent-browser.js");
    if (existsSync(launcherPath)) {
      cachedCommand = { command: process.execPath, prefixArgs: [launcherPath], source: "bundled-js" };
      return cachedCommand;
    }
  } catch {
    // Fall back to PATH lookup if package resolution fails in unusual runtimes.
  }

  cachedCommand = { command: "agent-browser", prefixArgs: [], source: "path" };
  return cachedCommand;
}

export function resetAgentBrowserCommandCache(): void {
  cachedCommand = undefined;
}

function buildExecSignal(options: ExecOptions): AbortSignal | undefined {
  const signals: AbortSignal[] = [];
  if (options.signal) signals.push(options.signal);
  if (options.timeoutMs !== undefined) signals.push(AbortSignal.timeout(options.timeoutMs));
  if (signals.length === 0) return undefined;
  return signals.length === 1 ? signals[0] : AbortSignal.any(signals);
}

export async function runAgentBrowser(args: string[], options: ExecOptions = {}): Promise<ExecResult> {
  const { command, prefixArgs } = resolveAgentBrowserCommand();
  const signal = buildExecSignal(options);

  try {
    const { stdout, stderr } = await execFileAsync(command, [...prefixArgs, ...args], {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      env: options.env ?? process.env,
      signal,
      killSignal: "SIGTERM",
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const err = error as NodeJS.ErrnoException & {
      stdout?: string;
      stderr?: string;
      code?: number | string;
      killed?: boolean;
    };
    const stdout = typeof err.stdout === "string" ? err.stdout : "";
    const stderr = typeof err.stderr === "string" ? err.stderr : "";

    if (options.signal?.aborted) {
      throw new Error(`agent-browser aborted (${args[0] ?? "command"})`);
    }
    if (signal?.aborted) {
      throw new Error(`agent-browser timed out after ${options.timeoutMs}ms (${args.slice(0, 3).join(" ")})`);
    }
    if (typeof err.code === "number") {
      if (options.allowFailure) return { code: err.code, stdout, stderr };
      const detail = (stderr || stdout).trim().slice(0, 500);
      throw new Error(
        `agent-browser exited ${err.code} (${args.slice(0, 3).join(" ")})${detail ? `: ${detail}` : ""}`,
      );
    }
    throw new Error(`Failed to execute agent-browser (${command}): ${err.message}`);
  }
}

export function parseEvalOutput<T = unknown>(rawStdout: string): T {
  const trimmed = rawStdout.trim();
  if (!trimmed || trimmed === "undefined") return undefined as T;
  const parsed: unknown = JSON.parse(trimmed);
  if (typeof parsed === "string" && (parsed.startsWith("{") || parsed.startsWith("["))) {
    try {
      return JSON.parse(parsed) as T;
    } catch {
      return parsed as T;
    }
  }
  return parsed as T;
}

interface DoctorCheck {
  id?: string;
  status?: string;
}

interface DoctorReport {
  checks?: DoctorCheck[];
}

export async function ensureChromeInstalled(options: { autoInstall?: boolean; signal?: AbortSignal } = {}): Promise<void> {
  const doctor = await runAgentBrowser(["doctor", "--json"], { allowFailure: true, signal: options.signal });
  let hasChrome = false;
  try {
    const report = JSON.parse(doctor.stdout) as DoctorReport;
    if (Array.isArray(report.checks)) {
      hasChrome = report.checks.some((check) => check.id === "chrome.installed" && check.status === "pass");
    }
  } catch {
    hasChrome = doctor.code === 0;
  }

  if (hasChrome) return;

  if (options.autoInstall === false) {
    throw new Error("No local Chrome/Chromium browser found. Run `agent-browser install` or set browser.executablePath.");
  }

  await runAgentBrowser(["install"], { signal: options.signal });
}

export class BrowserSession {
  readonly sessionName: string;
  private readonly launchArgs: string[];

  constructor(sessionName: string, launch: BrowserLaunchOptions = {}) {
    this.sessionName = sessionName;
    const args: string[] = ["--session", sessionName];
    if (launch.statePath) args.push("--state", launch.statePath);
    if (launch.profileDir) args.push("--profile", launch.profileDir);
    if (launch.headed) args.push("--headed");
    if (launch.userAgent) args.push("--user-agent", launch.userAgent);
    if (launch.executablePath) args.push("--executable-path", launch.executablePath);
    if (launch.args && launch.args.length > 0) args.push("--args", launch.args.join(","));
    if (launch.idleTimeout) args.push("--idle-timeout", launch.idleTimeout);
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

  async evalJson<T>(js: string, opts?: ExecOptions): Promise<T> {
    const raw = await this.evalRaw(js, opts);
    return parseEvalOutput<T>(raw);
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
    await runAgentBrowser([...this.sessionArgs(), "find", "role", role, "fill", "--name", name, text], opts);
  }

  async clickRole(role: string, name: string, opts?: ExecOptions): Promise<void> {
    await runAgentBrowser([...this.sessionArgs(), "find", "role", role, "click", "--name", name], opts);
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

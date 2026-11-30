import { spawn } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);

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

export async function runAgentBrowser(args: string[], options: ExecOptions = {}): Promise<ExecResult> {
  const { command, prefixArgs } = resolveAgentBrowserCommand();
  const timeoutMs = options.timeoutMs ?? 45_000;

  return new Promise<ExecResult>((resolvePromise, rejectPromise) => {
    if (options.signal?.aborted) {
      rejectPromise(new Error("agent-browser command aborted"));
      return;
    }

    const child = spawn(command, [...prefixArgs, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      env: options.env ?? process.env,
    });

    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let aborted = false;

    const killChild = () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill("SIGTERM");
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }, 2_000).unref();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, timeoutMs);
    timer.unref();

    const onAbort = () => {
      aborted = true;
      killChild();
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const cleanup = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    };

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });

    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(new Error(`Failed to spawn agent-browser (${command}): ${error.message}`));
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();

      const exitCode = code ?? 1;
      if (aborted) {
        rejectPromise(new Error(`agent-browser aborted (${args[0] ?? "command"})`));
        return;
      }
      if (timedOut) {
        rejectPromise(new Error(`agent-browser timed out after ${timeoutMs}ms (${args.slice(0, 3).join(" ")})`));
        return;
      }
      if (exitCode !== 0 && !options.allowFailure) {
        const detail = (stderr || stdout).trim().slice(0, 500);
        rejectPromise(
          new Error(`agent-browser exited ${exitCode} (${args.slice(0, 3).join(" ")})${detail ? `: ${detail}` : ""}`),
        );
        return;
      }
      resolvePromise({ code: exitCode, stdout, stderr });
    });
  });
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

export async function ensureChromeInstalled(options: { autoInstall?: boolean; signal?: AbortSignal } = {}): Promise<void> {
  const doctor = await runAgentBrowser(["doctor"], { allowFailure: true, timeoutMs: 25_000, signal: options.signal });
  const output = `${doctor.stdout}\n${doctor.stderr}`;
  const hasBrowser = /pass\s+.*(?:Chrome|Chromium|Brave|Edge)/i.test(output)
    || /pass\s+Headless launch/i.test(output);
  if (hasBrowser) return;

  if (options.autoInstall === false) {
    throw new Error("No local Chrome/Chromium browser found. Run `agent-browser install` or set browser.executablePath.");
  }

  await runAgentBrowser(["install"], { timeoutMs: 300_000, signal: options.signal });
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
    const res = await runAgentBrowser([...this.launchArgs, "open", url], { timeoutMs: 60_000, ...opts });
    return res.stdout;
  }

  async getUrl(opts?: ExecOptions): Promise<string> {
    const res = await runAgentBrowser([...this.sessionArgs(), "get", "url"], { timeoutMs: 20_000, ...opts });
    return res.stdout.trim();
  }

  async snapshot(opts?: ExecOptions): Promise<string> {
    const res = await runAgentBrowser([...this.sessionArgs(), "snapshot", "-i"], { timeoutMs: 30_000, ...opts });
    return res.stdout;
  }

  async evalRaw(js: string, opts?: ExecOptions): Promise<string> {
    const res = await runAgentBrowser([...this.sessionArgs(), "eval", js], { timeoutMs: 30_000, ...opts });
    return res.stdout.trim();
  }

  async evalJson<T>(js: string, opts?: ExecOptions): Promise<T> {
    const raw = await this.evalRaw(js, opts);
    return parseEvalOutput<T>(raw);
  }

  async click(selector: string, opts?: ExecOptions): Promise<void> {
    await runAgentBrowser([...this.sessionArgs(), "click", selector], { timeoutMs: 25_000, ...opts });
  }

  async hover(selector: string, opts?: ExecOptions): Promise<void> {
    await runAgentBrowser([...this.sessionArgs(), "hover", selector], { timeoutMs: 25_000, ...opts });
  }

  async fill(selector: string, text: string, opts?: ExecOptions): Promise<void> {
    await runAgentBrowser([...this.sessionArgs(), "fill", selector, text], { timeoutMs: 30_000, ...opts });
  }

  async fillRole(role: string, name: string, text: string, opts?: ExecOptions): Promise<void> {
    await runAgentBrowser([...this.sessionArgs(), "find", "role", role, "fill", "--name", name, text], {
      timeoutMs: 30_000,
      ...opts,
    });
  }

  async clickRole(role: string, name: string, opts?: ExecOptions): Promise<void> {
    await runAgentBrowser([...this.sessionArgs(), "find", "role", role, "click", "--name", name], {
      timeoutMs: 25_000,
      ...opts,
    });
  }

  async press(key: string, opts?: ExecOptions): Promise<void> {
    await runAgentBrowser([...this.sessionArgs(), "press", key], { timeoutMs: 15_000, ...opts });
  }

  async upload(selector: string, filePath: string, opts?: ExecOptions): Promise<void> {
    await runAgentBrowser([...this.sessionArgs(), "upload", selector, filePath], { timeoutMs: 60_000, ...opts });
  }

  async download(selector: string, destPath: string, opts?: ExecOptions): Promise<void> {
    await runAgentBrowser([...this.sessionArgs(), "download", selector, destPath], { timeoutMs: 120_000, ...opts });
  }

  async stateSave(destPath: string, opts?: ExecOptions): Promise<void> {
    await runAgentBrowser([...this.sessionArgs(), "state", "save", destPath], { timeoutMs: 25_000, ...opts });
  }

  async close(): Promise<void> {
    await runAgentBrowser([...this.sessionArgs(), "close"], { allowFailure: true, timeoutMs: 15_000 });
  }
}

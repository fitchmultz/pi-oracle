import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expandHomePath } from "./config.ts";

const require = createRequire(import.meta.url);
const execFileAsync = promisify(execFile);
const AGENT_BROWSER_CONFIG_PATH = fileURLToPath(new URL("./agent-browser.json", import.meta.url));
const DEFAULT_COMMAND_TIMEOUT_MS = 60_000;
const SIGKILL_ESCALATION_MS = 2_000;
const INSTALL_COMMAND_TIMEOUT_MS = 300_000;

const SCRUBBED_BROWSER_ENV_KEYS = [
  "SWEET_COOKIE_CHROME_SAFE_STORAGE_PASSWORD",
  "SWEET_COOKIE_BRAVE_SAFE_STORAGE_PASSWORD",
  "SWEET_COOKIE_EDGE_SAFE_STORAGE_PASSWORD",
] as const;

// Only scrub output-format, boundary, session-routing, and action-policy keys that corrupt
// Oracle's stdout parsing or conflict with Oracle's own isolated session arguments.
// Trusted user configuration (proxy, CA certs, CDP/provider, encryption keys, executablePath, etc.)
// is preserved.
const SCRUBBED_AGENT_BROWSER_ENV_KEYS = [
  "AGENT_BROWSER_CONFIG",
  "AGENT_BROWSER_JSON",
  "AGENT_BROWSER_ANNOTATE",
  "AGENT_BROWSER_DEBUG",
  "AGENT_BROWSER_CONTENT_BOUNDARIES",
  "AGENT_BROWSER_MAX_OUTPUT",
  "AGENT_BROWSER_HEADED",
  "AGENT_BROWSER_COLOR_SCHEME",
  "AGENT_BROWSER_HIDE_SCROLLBARS",
  "AGENT_BROWSER_SESSION",
  "AGENT_BROWSER_SESSION_NAME",
  "AGENT_BROWSER_RESTORE",
  "AGENT_BROWSER_RESTORE_SAVE",
  "AGENT_BROWSER_AUTOSAVE_INTERVAL_MS",
  "AGENT_BROWSER_RESTORE_CHECK_URL",
  "AGENT_BROWSER_RESTORE_CHECK_TEXT",
  "AGENT_BROWSER_RESTORE_CHECK_FN",
  "AGENT_BROWSER_PROFILE",
  "AGENT_BROWSER_STATE",
  "AGENT_BROWSER_ALLOWED_DOMAINS",
  "AGENT_BROWSER_ACTION_POLICY",
  "AGENT_BROWSER_CONFIRM_ACTIONS",
  "AGENT_BROWSER_CONFIRM_INTERACTIVE",
] as const;

const SCRUBBED_AGENT_BROWSER_CONFIG_KEYS = new Set([
  "json",
  "annotate",
  "debug",
  "contentBoundaries",
  "maxOutput",
  "headed",
  "colorScheme",
  "hideScrollbars",
  "session",
  "sessionName",
  "restore",
  "restoreSave",
  "autosaveIntervalMs",
  "restoreCheckUrl",
  "restoreCheckText",
  "restoreCheckFn",
  "profile",
  "state",
  "allowedDomains",
  "actionPolicy",
  "confirmActions",
  "confirmInteractive",
]);

const CA_CERT_CONFIG_KEYS = new Set(["caCert", "clearCaCert"]);

// agent-browser@0.45.0 accepts --ca-cert / config caCert across platforms only for these non-browser commands;
// local browser launches only support --ca-cert on Linux.
const CA_CERT_CROSS_PLATFORM_COMMANDS = new Set(["install", "doctor", "read", "upgrade", "session"]);

const GLOBAL_FLAGS_WITH_VALUE = new Set([
  "--session",
  "--session-name",
  "--profile",
  "--state",
  "--args",
  "--user-agent",
  "--executable-path",
  "--idle-timeout",
  "--config",
  "--proxy",
  "--proxy-bypass",
  "--ca-cert",
  "--cdp",
  "--provider",
  "-p",
]);

function isCrossPlatformCaCertCommand(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") return false;
    if (GLOBAL_FLAGS_WITH_VALUE.has(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) continue;
    return CA_CERT_CROSS_PLATFORM_COMMANDS.has(arg);
  }
  return true;
}

export function scrubBrowserSubprocessEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of SCRUBBED_BROWSER_ENV_KEYS) {
    delete next[key];
  }
  return next;
}

function readTrustedAgentBrowserConfig(
  baseEnv: NodeJS.ProcessEnv,
  stripCaCert = false,
): Record<string, unknown> | undefined {
  const explicitPath = baseEnv.AGENT_BROWSER_CONFIG?.trim();
  const home = baseEnv.HOME?.trim() || homedir();
  const candidate = explicitPath || (home ? join(home, ".agent-browser", "config.json") : "");
  if (!candidate || !existsSync(candidate)) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(candidate, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return undefined;
    }
    const filtered: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!SCRUBBED_AGENT_BROWSER_CONFIG_KEYS.has(key) && (!stripCaCert || !CA_CERT_CONFIG_KEYS.has(key))) {
        filtered[key] = value;
      }
    }
    return Object.keys(filtered).length > 0 ? filtered : undefined;
  } catch {
    return undefined;
  }
}

function resolveSanitizedConfigDir(baseEnv: NodeJS.ProcessEnv): string {
  const home = baseEnv.HOME?.trim() || homedir();
  const dataOverride = baseEnv.PI_ORACLE_DATA_DIR?.trim();
  if (dataOverride) {
    return join(resolve(expandHomePath(dataOverride, home)), "agent-browser-config");
  }
  const agentDir = baseEnv.PI_CODING_AGENT_DIR?.trim();
  const resolvedAgentDir = agentDir ? resolve(expandHomePath(agentDir, home)) : join(home, ".pi", "agent");
  return join(resolvedAgentDir, "oracle", "agent-browser-config");
}

interface BrowserCommandScope {
  signal: AbortSignal;
  remainingMs: () => number;
}

interface WindowsAclOptions {
  signal?: AbortSignal;
  timeout: number;
}

async function secureWindowsConfigDir(dir: string, { signal, timeout }: WindowsAclOptions): Promise<void> {
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot || !isAbsolute(systemRoot)) throw new Error("Cannot locate Windows system tools.");

  // Replace the whole DACL: removing inheritance alone can retain explicit grants on a reused cache.
  const script = `
    $ErrorActionPreference = 'Stop'
    $path = $env:PI_ORACLE_ACL_PATH
    $dir = Get-Item -LiteralPath $path -Force
    if (-not $dir.PSIsContainer -or ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      throw 'Oracle config cache path is not a regular directory.'
    }
    $user = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl = Get-Acl -LiteralPath $path
    if (-not $acl.GetOwner([Security.Principal.SecurityIdentifier]).Equals($user)) {
      throw 'Oracle config cache directory is not owned by the current user.'
    }
    $acl.SetSecurityDescriptorSddlForm("D:P(A;OICI;FA;;;$($user.Value))", [Security.AccessControl.AccessControlSections]::Access)
    Set-Acl -LiteralPath $path -AclObject $acl
  `;
  await execFileAsync(
    join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
    {
      env: { ...process.env, PI_ORACLE_ACL_PATH: dir },
      windowsHide: true,
      signal,
      timeout,
    },
  );
}

interface BrowserConfigOptions {
  stripCaCert?: boolean;
  platform?: NodeJS.Platform;
  secureWindowsDir?: (dir: string, options: WindowsAclOptions) => Promise<void>;
}

async function isOwnedPrivateDir(
  dirPath: string,
  platform: NodeJS.Platform,
  secureWindowsDir: NonNullable<BrowserConfigOptions["secureWindowsDir"]>,
  scope?: BrowserCommandScope,
): Promise<boolean> {
  const stat = lstatSync(dirPath);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    return false;
  }
  if (platform === "win32") {
    await secureWindowsDir(dirPath, {
      signal: scope?.signal,
      timeout: scope?.remainingMs() ?? DEFAULT_COMMAND_TIMEOUT_MS,
    });
    scope?.remainingMs();
    return true;
  }
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
    return false;
  }
  return (stat.mode & 0o077) === 0;
}

export function hasTrustedAgentBrowserCaCert(baseEnv: NodeJS.ProcessEnv = process.env): boolean {
  if (baseEnv.AGENT_BROWSER_CA_CERT?.trim()) {
    return true;
  }
  const config = readTrustedAgentBrowserConfig(baseEnv);
  const caCert = config?.caCert;
  return typeof caCert === "string" && caCert.trim().length > 0;
}

export function resolveAuthProfileDir(
  profileDir: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  // On Linux, browser launches preserve trusted caCert, which agent-browser rejects alongside --profile;
  // fall back to state-only interactive auth there. On non-Linux, browser launches strip caCert because
  // agent-browser only supports browser-trust --ca-cert on Linux, so --profile stays valid.
  if (platform === "linux" && hasTrustedAgentBrowserCaCert(baseEnv)) {
    return undefined;
  }
  return profileDir;
}

async function resolveTrustedAgentBrowserConfigPath(
  baseEnv: NodeJS.ProcessEnv,
  { stripCaCert = false, platform = process.platform, secureWindowsDir = secureWindowsConfigDir }: BrowserConfigOptions,
  scope?: BrowserCommandScope,
): Promise<string> {
  const filtered = readTrustedAgentBrowserConfig(baseEnv, stripCaCert);
  if (!filtered) {
    return AGENT_BROWSER_CONFIG_PATH;
  }
  try {
    const serialized = `${JSON.stringify(filtered)}\n`;
    const digest = createHash("sha256").update(serialized).digest("hex").slice(0, 16);
    const cacheDir = resolveSanitizedConfigDir(baseEnv);
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    if (!(await isOwnedPrivateDir(cacheDir, platform, secureWindowsDir, scope))) {
      return AGENT_BROWSER_CONFIG_PATH;
    }
    const target = join(cacheDir, `config-${digest}.json`);
    // On Windows, replace old files so the new file inherits only the hardened directory ACL.
    if (platform !== "win32" && existsSync(target)) {
      const targetStat = lstatSync(target);
      if (
        targetStat.isFile() &&
        !targetStat.isSymbolicLink() &&
        (typeof process.getuid !== "function" || targetStat.uid === process.getuid()) &&
        readFileSync(target, "utf8") === serialized
      ) {
        return target;
      }
    }
    const tmpFile = join(cacheDir, `.config-${digest}-${process.pid}-${randomUUID().slice(0, 8)}.tmp`);
    try {
      writeFileSync(tmpFile, serialized, { mode: 0o600, flag: "wx" });
      renameSync(tmpFile, target);
    } catch (error) {
      rmSync(tmpFile, { force: true });
      throw error;
    }
    return target;
  } catch {
    // A cancellation or expired command budget is not an ordinary ACL failure.
    scope?.remainingMs();
    return AGENT_BROWSER_CONFIG_PATH;
  }
}

export async function agentBrowserEnv(
  baseEnv: NodeJS.ProcessEnv,
  options: BrowserConfigOptions = {},
  scope?: BrowserCommandScope,
): Promise<NodeJS.ProcessEnv> {
  const stripCaCert = options.stripCaCert ?? false;
  const env = scrubBrowserSubprocessEnv(baseEnv);
  for (const key of SCRUBBED_AGENT_BROWSER_ENV_KEYS) {
    delete env[key];
  }
  if (stripCaCert) {
    delete env.AGENT_BROWSER_CA_CERT;
  }
  // Pin an explicit config file so agent-browser never loads untrusted repo ./agent-browser.json,
  // while preserving trusted user settings from ~/.agent-browser/config.json (or AGENT_BROWSER_CONFIG).
  env.AGENT_BROWSER_CONFIG = await resolveTrustedAgentBrowserConfigPath(baseEnv, options, scope);
  return env;
}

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
  config?: Omit<BrowserConfigOptions, "stripCaCert">;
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
  if (process.platform === "win32" && process.arch === "x64") {
    return { packageName: "@agent-browser/cli-win32-x64-msvc", binaryName: "agent-browser.exe" };
  }
  if (process.platform === "darwin" && process.arch === "arm64") {
    return { packageName: "@agent-browser/cli-darwin-arm64", binaryName: "agent-browser" };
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

  cachedCommand = {
    command: process.platform === "win32" ? "agent-browser.exe" : "agent-browser",
    prefixArgs: [],
    source: "path",
  };
  return cachedCommand;
}

export function resetAgentBrowserCommandCache(): void {
  cachedCommand = undefined;
}

export async function runAgentBrowser(args: string[], options: ExecOptions = {}): Promise<ExecResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  const deadline = performance.now() + timeoutMs;
  const timeoutSignal = AbortSignal.timeout(Math.ceil(timeoutMs));
  const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
  const remainingMs = () => {
    if (options.signal?.aborted) throw new Error(`agent-browser aborted (${args[0] ?? "command"})`);
    const remaining = deadline - performance.now();
    if (timeoutSignal.aborted || remaining <= 0) {
      throw new Error(`agent-browser timed out after ${timeoutMs}ms (${args.slice(0, 3).join(" ")})`);
    }
    return Math.ceil(remaining);
  };

  remainingMs();
  const { command, prefixArgs } = resolveAgentBrowserCommand();
  const env = await agentBrowserEnv(
    options.env ?? process.env,
    { ...options.config, stripCaCert: process.platform !== "linux" && !isCrossPlatformCaCertCommand(args) },
    { signal, remainingMs },
  );
  remainingMs();

  return new Promise<ExecResult>((resolvePromise, rejectPromise) => {
    let settled = false;
    let killEscalation: NodeJS.Timeout | undefined;

    const child = execFile(
      command,
      [...prefixArgs, ...args],
      {
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
        env,
      },
      (error, stdout, stderr) => {
        if (settled) return;
        settled = true;
        cleanup();

        try {
          remainingMs();
        } catch (error) {
          rejectPromise(error);
          return;
        }
        if (!error) {
          resolvePromise({ code: 0, stdout, stderr });
          return;
        }
        const err = error as NodeJS.ErrnoException & { code?: number | string };
        if (typeof err.code === "number") {
          if (options.allowFailure) {
            resolvePromise({ code: err.code, stdout, stderr });
            return;
          }
          const detail = (stderr || stdout).trim().slice(0, 500);
          rejectPromise(
            new Error(
              `agent-browser exited ${err.code} (${args.slice(0, 3).join(" ")})${detail ? `: ${detail}` : ""}`,
            ),
          );
          return;
        }
        rejectPromise(new Error(`Failed to execute agent-browser (${command}): ${err.message}`));
      },
    );

    // Close stdin immediately so stdin-reading commands receive EOF instead of hanging.
    child.stdin?.end();

    const terminateChild = () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill("SIGTERM");
      killEscalation = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }, SIGKILL_ESCALATION_MS);
      killEscalation.unref();
    };

    signal.addEventListener("abort", terminateChild, { once: true });

    const cleanup = () => {
      if (killEscalation) clearTimeout(killEscalation);
      signal.removeEventListener("abort", terminateChild);
    };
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

  await runAgentBrowser(["install"], { signal: options.signal, timeoutMs: INSTALL_COMMAND_TIMEOUT_MS });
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

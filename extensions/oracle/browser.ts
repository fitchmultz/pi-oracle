import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expandHomePath } from "./config.ts";

const require = createRequire(import.meta.url);
const AGENT_BROWSER_CONFIG_PATH = fileURLToPath(new URL("./agent-browser.json", import.meta.url));
const DEFAULT_COMMAND_TIMEOUT_MS = 60_000;
const SIGKILL_ESCALATION_MS = 2_000;
const INSTALL_COMMAND_TIMEOUT_MS = 300_000;

const SCRUBBED_BROWSER_ENV_KEYS = new Set([
  "SWEET_COOKIE_CHROME_SAFE_STORAGE_PASSWORD",
  "SWEET_COOKIE_BRAVE_SAFE_STORAGE_PASSWORD",
  "SWEET_COOKIE_EDGE_SAFE_STORAGE_PASSWORD",
  // Keep the trusted config path for the worker; only agentBrowserLaunchConfig reads and pins it.
  // Drop ambient output, session-routing, and policy overrides that conflict with Oracle.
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
]);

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
const CA_CERT_CROSS_PLATFORM_COMMANDS = new Set([
  "install",
  "doctor",
  "read",
  "upgrade",
  "session",
]);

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
  "--headers",
  "--cdp-headers",
  "--extension",
  "--init-script",
  "--input-mode",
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

export function scrubBrowserSubprocessEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = {};
  const keys = Object.keys(baseEnv);
  // Like Node's Windows spawn, keep the first defined key in lexicographic order.
  if (platform === "win32") keys.sort();
  for (const key of keys) {
    const name = platform === "win32" ? key.toUpperCase() : key;
    const value = baseEnv[key];
    if (value !== undefined && !SCRUBBED_BROWSER_ENV_KEYS.has(name) && !Object.hasOwn(next, name)) {
      next[name] = value;
    }
  }
  return next;
}

// agent-browser v0.45.0: only fields in cli/src/flags.rs Config with an env equivalent.
const WINDOWS_TRUSTED_CONFIG_STRING_ENV = {
  namespace: "AGENT_BROWSER_NAMESPACE",
  executablePath: "AGENT_BROWSER_EXECUTABLE_PATH",
  proxy: "AGENT_BROWSER_PROXY",
  proxyBypass: "AGENT_BROWSER_PROXY_BYPASS",
  userAgent: "AGENT_BROWSER_USER_AGENT",
  downloadPath: "AGENT_BROWSER_DOWNLOAD_PATH",
  engine: "AGENT_BROWSER_ENGINE",
  device: "AGENT_BROWSER_IOS_DEVICE",
  args: "AGENT_BROWSER_ARGS",
  provider: "AGENT_BROWSER_PROVIDER",
  cdp: "AGENT_BROWSER_CDP",
  cdpHeaders: "AGENT_BROWSER_CDP_HEADERS",
  model: "AI_GATEWAY_MODEL",
  screenshotDir: "AGENT_BROWSER_SCREENSHOT_DIR",
  screenshotFormat: "AGENT_BROWSER_SCREENSHOT_FORMAT",
};

// For these fields the CLI ORs the config boolean with the ambient env boolean.
const WINDOWS_TRUSTED_CONFIG_TRUE_ENV = {
  allowFileAccess: "AGENT_BROWSER_ALLOW_FILE_ACCESS",
  ignoreHttpsErrors: "AGENT_BROWSER_IGNORE_HTTPS_ERRORS",
  webgpu: "AGENT_BROWSER_WEBGPU",
  pinTab: "AGENT_BROWSER_PIN_TAB",
  noAutoDialog: "AGENT_BROWSER_NO_AUTO_DIALOG",
  noWebmcp: "AGENT_BROWSER_NO_WEBMCP",
  autoConnect: "AGENT_BROWSER_AUTO_CONNECT",
};

const WINDOWS_TRUSTED_CONFIG_LIST_ENV = {
  enable: "AGENT_BROWSER_ENABLE",
  capture: "AGENT_BROWSER_CAPTURE",
};

const WINDOWS_TRUSTED_CONFIG_PATH_FLAGS = [
  ["extensions", "AGENT_BROWSER_EXTENSIONS", "--extension"],
  ["initScripts", "AGENT_BROWSER_INIT_SCRIPTS", "--init-script"],
] as const;

function hasAgentBrowserEnvList(value: string | undefined): boolean {
  return value?.split(",").some((item) => /\P{White_Space}/u.test(item)) ?? false;
}

interface InspectedTrustedConfig {
  candidatePath: string;
  filtered: Record<string, unknown>;
  removedKeys: boolean;
}

function inspectTrustedAgentBrowserConfig(
  baseEnv: NodeJS.ProcessEnv,
  stripCaCert = false,
): InspectedTrustedConfig | undefined {
  const explicitPath = baseEnv.AGENT_BROWSER_CONFIG?.trim();
  const home = baseEnv.HOME?.trim() || baseEnv.USERPROFILE?.trim() || homedir();
  const candidate = explicitPath || (home ? join(home, ".agent-browser", "config.json") : "");
  if (!candidate || !existsSync(candidate)) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(candidate, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return undefined;
    }
    const filtered: Record<string, unknown> = Object.create(null);
    let removedKeys = false;
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (
        !SCRUBBED_AGENT_BROWSER_CONFIG_KEYS.has(key) &&
        (!stripCaCert || !CA_CERT_CONFIG_KEYS.has(key))
      ) {
        filtered[key] = value;
      } else {
        removedKeys = true;
      }
    }
    if (Object.keys(filtered).length === 0) {
      return undefined;
    }
    return { candidatePath: resolve(candidate), filtered, removedKeys };
  } catch {
    return undefined;
  }
}

function isAgentBrowserIdleTimeout(value: string | undefined): boolean {
  // v0.45.0 trims with Rust str::trim() (Unicode White_Space, including U+0085) and parses u64 ms or s/m/h.
  const trimmed = value?.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "") ?? "";
  const match = /^(\+?\d+)([smh])?$/.exec(trimmed);
  if (!match) return false;
  const [, amount, unit] = match;
  const multiplier = unit === "h" ? 3_600_000n : unit === "m" ? 60_000n : unit === "s" ? 1_000n : 1n;
  return BigInt(amount!) * multiplier <= 0xffff_ffff_ffff_ffffn;
}

function applyTrustedConfigToEnv(
  env: NodeJS.ProcessEnv,
  filtered: Readonly<Record<string, unknown>>,
): void {
  for (const [key, envKey] of Object.entries(WINDOWS_TRUSTED_CONFIG_STRING_ENV)) {
    const value = filtered[key];
    if (typeof value === "string") env[envKey] ??= value;
  }
  if (typeof filtered.idleTimeout === "string" && !isAgentBrowserIdleTimeout(env.AGENT_BROWSER_IDLE_TIMEOUT_MS)) {
    env.AGENT_BROWSER_IDLE_TIMEOUT_MS = filtered.idleTimeout;
  }
  for (const [key, envKey] of Object.entries(WINDOWS_TRUSTED_CONFIG_TRUE_ENV)) {
    if (filtered[key] === true) env[envKey] = "true";
  }
  for (const [key, envKey] of Object.entries(WINDOWS_TRUSTED_CONFIG_LIST_ENV)) {
    const value = filtered[key];
    const existing = env[envKey];
    // Unlike capture, enable falls back to config for an empty env list.
    if ((key === "capture" && existing !== undefined) || hasAgentBrowserEnvList(existing)) {
      continue;
    }
    if (Array.isArray(value) && value.every((item) => typeof item === "string")) env[envKey] = value.join(",");
  }
  if (Array.isArray(filtered.plugins)) {
    env.AGENT_BROWSER_PLUGINS ??= JSON.stringify(filtered.plugins);
  }
  const quality = filtered.screenshotQuality;
  if (typeof quality === "number" && Number.isInteger(quality) && quality >= 0 && quality <= 0xffffffff) {
    env.AGENT_BROWSER_SCREENSHOT_QUALITY ??= String(quality);
  }
  if (typeof filtered.useSystemCa === "boolean") {
    env.AGENT_BROWSER_USE_SYSTEM_CA ??= String(filtered.useSystemCa);
  }
  // A real env CA setting overrides both config CA settings. Otherwise use config's CA
  // before its clearCaCert, as the CLI does.
  const clear = env.AGENT_BROWSER_CLEAR_CA_CERT;
  if (typeof filtered.caCert === "string" &&
    (clear === undefined || ["0", "false", "no", ""].includes(clear.toLowerCase()))) {
    env.AGENT_BROWSER_CA_CERT ??= filtered.caCert;
  }
  if (typeof filtered.clearCaCert === "boolean") {
    env.AGENT_BROWSER_CLEAR_CA_CERT ??= String(filtered.clearCaCert);
  }
}

function resolveSanitizedConfigDir(baseEnv: NodeJS.ProcessEnv): string {
  const home = baseEnv.HOME?.trim() || homedir();
  const dataOverride = baseEnv.PI_ORACLE_DATA_DIR?.trim();
  if (dataOverride) {
    return join(resolve(expandHomePath(dataOverride, home)), "agent-browser-config");
  }
  const agentDir = baseEnv.PI_CODING_AGENT_DIR?.trim();
  const resolvedAgentDir = agentDir
    ? resolve(expandHomePath(agentDir, home))
    : join(home, ".pi", "agent");
  return join(resolvedAgentDir, "oracle", "agent-browser-config");
}

export interface BrowserConfigOptions {
  stripCaCert?: boolean;
  platform?: NodeJS.Platform;
}

function isOwnedPrivateDir(dirPath: string): boolean {
  const stat = lstatSync(dirPath);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    return false;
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
  const inspected = inspectTrustedAgentBrowserConfig(baseEnv);
  const caCert = inspected?.filtered.caCert;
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

function resolvePosixTrustedConfigPath(
  baseEnv: NodeJS.ProcessEnv,
  inspected: InspectedTrustedConfig,
): string {
  try {
    const serialized = `${JSON.stringify(inspected.filtered)}\n`;
    const digest = createHash("sha256").update(serialized).digest("hex").slice(0, 16);
    const cacheDir = resolveSanitizedConfigDir(baseEnv);
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    if (!isOwnedPrivateDir(cacheDir)) {
      return AGENT_BROWSER_CONFIG_PATH;
    }
    const target = join(cacheDir, `config-${digest}.json`);
    if (existsSync(target)) {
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
    const tmpFile = join(
      cacheDir,
      `.config-${digest}-${process.pid}-${randomUUID().slice(0, 8)}.tmp`,
    );
    try {
      writeFileSync(tmpFile, serialized, { mode: 0o600, flag: "wx" });
      renameSync(tmpFile, target);
    } catch (error) {
      rmSync(tmpFile, { force: true });
      throw error;
    }
    return target;
  } catch {
    return AGENT_BROWSER_CONFIG_PATH;
  }
}

function hasCliFlag(args: readonly string[], flag: string): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") return false;
    if (arg === flag || arg.startsWith(`${flag}=`)) return true;
    if (GLOBAL_FLAGS_WITH_VALUE.has(arg)) {
      i += 1;
    }
  }
  return false;
}

function projectWindowsPathArgs(
  env: NodeJS.ProcessEnv,
  filtered: Readonly<Record<string, unknown>>,
): string[] {
  const args: string[] = [];
  for (const [key, envKey, flag] of WINDOWS_TRUSTED_CONFIG_PATH_FLAGS) {
    if (hasAgentBrowserEnvList(env[envKey])) continue;
    const paths = filtered[key];
    if (Array.isArray(paths) && paths.every((path) => typeof path === "string")) {
      for (const path of paths) args.push(flag, path);
    }
  }
  return args;
}

function projectWindowsHeaders(args: readonly string[], headers: unknown): string | undefined {
  if (hasCliFlag(args, "--headers")) return undefined;
  if (typeof headers === "string") return headers;
  if (headers && typeof headers === "object" && !Array.isArray(headers)) {
    return JSON.stringify(headers);
  }
  return undefined;
}

async function createPrivateHeaderConfig(headers: string): Promise<{ path: string; dispose: () => void }> {
  // In v0.45.0 origin headers are config/CLI-only (AGENT_BROWSER_CDP_HEADERS is unrelated).
  // Windows ignores POSIX modes; create an owner-only inheritable DACL before writing any secret.
  const dir = process.platform === "win32"
    ? join(tmpdir(), `oracle-headers-${randomUUID()}`)
    : mkdtempSync(join(tmpdir(), "oracle-headers-"));
  const dispose = () => rmSync(dir, { recursive: true, force: true });
  try {
    if (process.platform === "win32") {
      const systemRoot =
        process.env.SystemRoot && /^[A-Za-z]:[\\/]/u.test(process.env.SystemRoot)
          ? process.env.SystemRoot
          : "C:\\Windows";
      const powershell = win32.join(
        systemRoot,
        "System32", "WindowsPowerShell", "v1.0", "powershell.exe",
      );
      await promisify(execFile)(powershell, ["-NoProfile", "-NonInteractive", "-Command", `
        $ErrorActionPreference = 'Stop'
        $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
        $acl = [Security.AccessControl.DirectorySecurity]::new()
        $acl.SetAccessRuleProtection($true, $false)
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
          $sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
        [void][IO.Directory]::CreateDirectory($env:PI_ORACLE_HEADER_CONFIG_DIR, $acl)
      `], {
        env: { ...process.env, PI_ORACLE_HEADER_CONFIG_DIR: dir },
        windowsHide: true,
        timeout: 3_000,
      });
    }
    const path = join(dir, "config.json");
    writeFileSync(path, JSON.stringify({ headers }), { mode: 0o600, flag: "wx" });
    return { path, dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}

function agentBrowserLaunchConfig(
  baseEnv: NodeJS.ProcessEnv,
  args: readonly string[],
  options: BrowserConfigOptions = {},
): { env: NodeJS.ProcessEnv; extraArgs: string[]; headers?: string } {
  const stripCaCert = options.stripCaCert ?? false;
  const platform = options.platform ?? process.platform;
  const env = scrubBrowserSubprocessEnv(baseEnv, platform);
  // Pin an explicit config file so agent-browser never loads untrusted repo ./agent-browser.json,
  // while preserving trusted user settings from ~/.agent-browser/config.json (or AGENT_BROWSER_CONFIG).
  const inspected = inspectTrustedAgentBrowserConfig(env, stripCaCert);
  if (stripCaCert) delete env.AGENT_BROWSER_CA_CERT;
  if (!inspected) {
    env.AGENT_BROWSER_CONFIG = AGENT_BROWSER_CONFIG_PATH;
    return { env, extraArgs: [] };
  }
  if (platform === "win32") {
    // Node on Windows does not enforce or verify 0700/0600 DACLs via fs modes, so never write a
    // persistent sanitized config copy to disk. Forward mixed configs via env, repeatable
    // path flags, and (only for origin headers) a private per-invocation file.
    if (!inspected.removedKeys) {
      env.AGENT_BROWSER_CONFIG = inspected.candidatePath;
      return { env, extraArgs: [] };
    }
    applyTrustedConfigToEnv(env, inspected.filtered);
    env.AGENT_BROWSER_CONFIG = AGENT_BROWSER_CONFIG_PATH;
    return {
      env,
      extraArgs: projectWindowsPathArgs(env, inspected.filtered),
      headers: projectWindowsHeaders(args, inspected.filtered.headers),
    };
  }
  env.AGENT_BROWSER_CONFIG = resolvePosixTrustedConfigPath(baseEnv, inspected);
  return { env, extraArgs: [] };
}

export function agentBrowserEnv(
  baseEnv: NodeJS.ProcessEnv,
  options: BrowserConfigOptions = {},
): NodeJS.ProcessEnv {
  return agentBrowserLaunchConfig(baseEnv, [], options).env;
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
  sigkillEscalationMs?: number;
  cwd?: string;
  signal?: AbortSignal;
  allowFailure?: boolean;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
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
      const procReport = process.report as
        | {
            excludeNetwork?: boolean;
            getReport?: () => { header?: { glibcVersionRuntime?: string } };
          }
        | undefined;
      if (procReport) procReport.excludeNetwork = true;
      const report = procReport?.getReport?.();
      if (!report?.header?.glibcVersionRuntime) {
        const loaderArch = archKey === "arm64" ? "aarch64" : "x86_64";
        libc = existsSync(`/lib/ld-musl-${loaderArch}.so.1`) ? "musl" : "gnu";
      }
    } catch {
      libc = "gnu";
    }
    return {
      packageName: `@agent-browser/cli-linux-${archKey}-${libc}`,
      binaryName: "agent-browser",
    };
  }
  return undefined;
}

export function resolveAgentBrowserCommand(): AgentBrowserCommand {
  const override = process.env.PI_ORACLE_AGENT_BROWSER_BIN?.trim();
  if (override) {
    if ((override.includes("/") || override.includes("\\")) && /\.(?:m|c)?js$/iu.test(override)) {
      return { command: process.execPath, prefixArgs: [override], source: "env" };
    }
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
      cachedCommand = {
        command: process.execPath,
        prefixArgs: [launcherPath],
        source: "bundled-js",
      };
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

export async function runAgentBrowser(
  args: string[],
  options: ExecOptions = {},
): Promise<ExecResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  const deadline = performance.now() + timeoutMs;
  const timeoutSignal = AbortSignal.timeout(Math.ceil(timeoutMs));
  const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
  const remainingMs = () => {
    if (options.signal?.aborted) throw new Error(`agent-browser aborted (${args[0] ?? "command"})`);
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
  if (headerConfig) env.AGENT_BROWSER_CONFIG = headerConfig.path;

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
      }, options.sigkillEscalationMs ?? SIGKILL_ESCALATION_MS);
      killEscalation.unref();
    };

    signal.addEventListener("abort", terminateChild, { once: true });

    const cleanup = () => {
      if (killEscalation) clearTimeout(killEscalation);
      signal.removeEventListener("abort", terminateChild);
    };
  }).finally(() => headerConfig?.dispose());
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

export async function ensureChromeInstalled(
  options: { autoInstall?: boolean; signal?: AbortSignal } = {},
): Promise<void> {
  const doctor = await runAgentBrowser(["doctor", "--json"], {
    allowFailure: true,
    signal: options.signal,
  });
  let hasChrome = false;
  try {
    const report = JSON.parse(doctor.stdout) as DoctorReport;
    if (Array.isArray(report.checks)) {
      hasChrome = report.checks.some(
        (check) => check.id === "chrome.installed" && check.status === "pass",
      );
    }
  } catch {
    hasChrome = doctor.code === 0;
  }

  if (hasChrome) return;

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

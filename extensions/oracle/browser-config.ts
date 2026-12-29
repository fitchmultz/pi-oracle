import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expandHomePath, isRecord } from "./config.ts";

const AGENT_BROWSER_CONFIG_PATH = fileURLToPath(new URL("./agent-browser.json", import.meta.url));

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
  "AGENT_BROWSER_OBSERVE",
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
  "observe",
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

// agent-browser@0.45.1 accepts --ca-cert / config caCert across platforms only for these non-browser commands;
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
  "--capabilities",
  "--max-sessions",
  "--extension",
  "--init-script",
  "--input-mode",
  "-p",
]);

function* cliArgsWithoutFlagValues(args: readonly string[]): Generator<string> {
  const tokens = args.values();
  for (const arg of tokens) {
    yield arg;
    if (GLOBAL_FLAGS_WITH_VALUE.has(arg)) {
      tokens.next();
    }
  }
}

export function isCrossPlatformCaCertCommand(args: readonly string[]): boolean {
  for (const arg of cliArgsWithoutFlagValues(args)) {
    if (arg === "--") {
      return false;
    }
    if (arg.startsWith("-")) {
      continue;
    }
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
  if (platform === "win32") {
    keys.sort();
  }
  for (const key of keys) {
    const name = platform === "win32" ? key.toUpperCase() : key;
    const value = baseEnv[key];
    if (value !== undefined && !SCRUBBED_BROWSER_ENV_KEYS.has(name) && !Object.hasOwn(next, name)) {
      next[name] = value;
    }
  }
  return next;
}

// agent-browser v0.45.1: only fields in cli/src/flags.rs Config with an env equivalent.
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
  capabilities: "AGENT_BROWSER_CAPABILITIES",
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

export function trimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function trustedConfigPath(env: NodeJS.ProcessEnv): string {
  const explicitPath = trimmedString(env.AGENT_BROWSER_CONFIG);
  const home = trimmedString(env.HOME) ?? trimmedString(env.USERPROFILE) ?? homedir();
  return explicitPath ?? (home !== "" ? join(home, ".agent-browser", "config.json") : "");
}

function inspectTrustedAgentBrowserConfig(
  baseEnv: NodeJS.ProcessEnv,
  stripCaCert = false,
): InspectedTrustedConfig | undefined {
  const candidate = trustedConfigPath(baseEnv);
  if (!existsSync(candidate)) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(candidate, "utf8"));
    if (!isRecord(parsed)) {
      return undefined;
    }
    const filtered: Record<string, unknown> = { __proto__: null };
    let removedKeys = false;
    for (const [key, value] of Object.entries(parsed)) {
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

const IDLE_TIMEOUT_UNITS = new Map([
  ["h", 3_600_000n],
  ["m", 60_000n],
  ["s", 1_000n],
]);

function isAgentBrowserIdleTimeout(value: string | undefined): boolean {
  // v0.45.1 trims with Rust str::trim() (Unicode White_Space, including U+0085) and parses u64 ms or s/m/h.
  const trimmed = value?.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "") ?? "";
  const match = /^(\+?\d+)([smh])?$/.exec(trimmed);
  if (!match) {
    return false;
  }
  const [, amount, unit = ""] = match;
  const multiplier = IDLE_TIMEOUT_UNITS.get(unit) ?? 1n;
  return amount !== undefined && BigInt(amount) * multiplier <= 0xffff_ffff_ffff_ffffn;
}

function isAgentBrowserMaxSessions(value: string | undefined): boolean {
  const trimmed = value?.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "") ?? "";
  return /^\+?\d+$/.test(trimmed) && BigInt(trimmed) <= 0xffff_ffff_ffff_ffffn;
}

function trustedMaxSessions(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    return String(value);
  }
  return typeof value === "string" && isAgentBrowserMaxSessions(value) ? value : undefined;
}

function trustedScalarEnv(
  env: NodeJS.ProcessEnv,
  filtered: Readonly<Record<string, unknown>>,
): NodeJS.ProcessEnv {
  const overrides: NodeJS.ProcessEnv = {};
  for (const [key, envKey] of Object.entries(WINDOWS_TRUSTED_CONFIG_STRING_ENV)) {
    const value = filtered[key];
    if (typeof value === "string" && env[envKey] === undefined) {
      overrides[envKey] = value;
    }
  }
  if (
    typeof filtered.idleTimeout === "string" &&
    !isAgentBrowserIdleTimeout(env.AGENT_BROWSER_IDLE_TIMEOUT_MS)
  ) {
    overrides.AGENT_BROWSER_IDLE_TIMEOUT_MS = filtered.idleTimeout;
  }
  if (
    typeof filtered.smoothScrolling === "boolean" &&
    env.AGENT_BROWSER_SMOOTH_SCROLLING === undefined
  ) {
    overrides.AGENT_BROWSER_SMOOTH_SCROLLING = String(filtered.smoothScrolling);
  }
  for (const [key, envKey] of Object.entries(WINDOWS_TRUSTED_CONFIG_TRUE_ENV)) {
    if (filtered[key] === true) {
      overrides[envKey] = "true";
    }
  }
  return overrides;
}

function trustedListEnv(
  env: NodeJS.ProcessEnv,
  filtered: Readonly<Record<string, unknown>>,
): NodeJS.ProcessEnv {
  const overrides: NodeJS.ProcessEnv = {};
  for (const [key, envKey] of Object.entries(WINDOWS_TRUSTED_CONFIG_LIST_ENV)) {
    const value = filtered[key];
    const existing = env[envKey];
    // Unlike capture, enable falls back to config for an empty env list.
    if ((key === "capture" && existing !== undefined) || hasAgentBrowserEnvList(existing)) {
      continue;
    }
    if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
      overrides[envKey] = value.join(",");
    }
  }
  if (Array.isArray(filtered.plugins) && env.AGENT_BROWSER_PLUGINS === undefined) {
    overrides.AGENT_BROWSER_PLUGINS = JSON.stringify(filtered.plugins);
  }
  return overrides;
}

function trustedCaEnv(
  env: NodeJS.ProcessEnv,
  filtered: Readonly<Record<string, unknown>>,
): NodeJS.ProcessEnv {
  const overrides: NodeJS.ProcessEnv = {};
  if (typeof filtered.useSystemCa === "boolean" && env.AGENT_BROWSER_USE_SYSTEM_CA === undefined) {
    overrides.AGENT_BROWSER_USE_SYSTEM_CA = String(filtered.useSystemCa);
  }
  // A real env CA setting overrides both config CA settings. Otherwise use config's CA
  // before its clearCaCert, as the CLI does.
  const clear = env.AGENT_BROWSER_CLEAR_CA_CERT;
  if (
    typeof filtered.caCert === "string" &&
    env.AGENT_BROWSER_CA_CERT === undefined &&
    (clear === undefined || ["0", "false", "no", ""].includes(clear.toLowerCase()))
  ) {
    overrides.AGENT_BROWSER_CA_CERT = filtered.caCert;
  }
  if (typeof filtered.clearCaCert === "boolean" && clear === undefined) {
    overrides.AGENT_BROWSER_CLEAR_CA_CERT = String(filtered.clearCaCert);
  }
  return overrides;
}

function projectWindowsEnv(
  baseEnv: NodeJS.ProcessEnv,
  filtered: Readonly<Record<string, unknown>>,
): NodeJS.ProcessEnv {
  const env = {
    ...baseEnv,
    ...trustedScalarEnv(baseEnv, filtered),
    ...trustedListEnv(baseEnv, filtered),
  };
  const quality = filtered.screenshotQuality;
  if (
    typeof quality === "number" &&
    Number.isInteger(quality) &&
    quality >= 0 &&
    quality <= 0xffffffff
  ) {
    env.AGENT_BROWSER_SCREENSHOT_QUALITY ??= String(quality);
  }
  const maxSessions = trustedMaxSessions(filtered.maxSessions);
  if (maxSessions !== undefined && !isAgentBrowserMaxSessions(env.AGENT_BROWSER_MAX_SESSIONS)) {
    env.AGENT_BROWSER_MAX_SESSIONS = maxSessions;
  }
  return Object.assign(env, trustedCaEnv(baseEnv, filtered));
}

function resolveSanitizedConfigDir(baseEnv: NodeJS.ProcessEnv): string {
  const home = trimmedString(baseEnv.HOME) ?? homedir();
  const dataOverride = trimmedString(baseEnv.PI_ORACLE_DATA_DIR);
  if (dataOverride !== undefined) {
    return join(resolve(expandHomePath(dataOverride, home)), "agent-browser-config");
  }
  const agentDir = trimmedString(baseEnv.PI_CODING_AGENT_DIR);
  const resolvedAgentDir =
    agentDir !== undefined ? resolve(expandHomePath(agentDir, home)) : join(home, ".pi", "agent");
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
  if (trimmedString(baseEnv.AGENT_BROWSER_CA_CERT) !== undefined) {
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
  for (const arg of cliArgsWithoutFlagValues(args)) {
    if (arg === "--") {
      return false;
    }
    if (arg === flag || arg.startsWith(`${flag}=`)) {
      return true;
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
    if (hasAgentBrowserEnvList(env[envKey])) {
      continue;
    }
    const paths = filtered[key];
    if (Array.isArray(paths) && paths.every((path) => typeof path === "string")) {
      for (const path of paths) {
        args.push(flag, path);
      }
    }
  }
  return args;
}

function projectWindowsHeaders(args: readonly string[], headers: unknown): string | undefined {
  if (hasCliFlag(args, "--headers")) {
    return undefined;
  }
  if (typeof headers === "string") {
    return headers;
  }
  if (isRecord(headers)) {
    return JSON.stringify(headers);
  }
  return undefined;
}

export async function createPrivateHeaderConfig(
  headers: string,
): Promise<{ path: string; dispose: () => void }> {
  // In v0.45.1 origin headers are config/CLI-only (AGENT_BROWSER_CDP_HEADERS is unrelated).
  // Windows ignores POSIX modes; create an owner-only inheritable DACL before writing any secret.
  const dir =
    process.platform === "win32"
      ? join(tmpdir(), `oracle-headers-${randomUUID()}`)
      : mkdtempSync(join(tmpdir(), "oracle-headers-"));
  const dispose = () => rmSync(dir, { recursive: true, force: true });
  try {
    if (process.platform === "win32") {
      const systemRoot =
        process.env.SystemRoot !== undefined && /^[A-Za-z]:[\\/]/u.test(process.env.SystemRoot)
          ? process.env.SystemRoot
          : "C:\\Windows";
      const powershell = win32.join(
        systemRoot,
        "System32",
        "WindowsPowerShell",
        "v1.0",
        "powershell.exe",
      );
      await promisify(execFile)(
        powershell,
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `
        $ErrorActionPreference = 'Stop'
        $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
        $acl = [Security.AccessControl.DirectorySecurity]::new()
        $acl.SetAccessRuleProtection($true, $false)
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
          $sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
        [void][IO.Directory]::CreateDirectory($env:PI_ORACLE_HEADER_CONFIG_DIR, $acl)
      `,
        ],
        {
          env: { ...process.env, PI_ORACLE_HEADER_CONFIG_DIR: dir },
          windowsHide: true,
          timeout: 3_000,
        },
      );
    }
    const path = join(dir, "config.json");
    writeFileSync(path, JSON.stringify({ headers }), { mode: 0o600, flag: "wx" });
    return { path, dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}

export function agentBrowserLaunchConfig(
  baseEnv: NodeJS.ProcessEnv,
  args: readonly string[],
  options: BrowserConfigOptions = {},
): { env: NodeJS.ProcessEnv; extraArgs: string[]; headers?: string | undefined } {
  const stripCaCert = options.stripCaCert ?? false;
  const platform = options.platform ?? process.platform;
  const env = scrubBrowserSubprocessEnv(baseEnv, platform);
  // Pin an explicit config file so agent-browser never loads untrusted repo ./agent-browser.json,
  // while preserving trusted user settings from ~/.agent-browser/config.json (or AGENT_BROWSER_CONFIG).
  const inspected = inspectTrustedAgentBrowserConfig(env, stripCaCert);
  if (stripCaCert) {
    delete env.AGENT_BROWSER_CA_CERT;
  }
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
    const projected = projectWindowsEnv(env, inspected.filtered);
    projected.AGENT_BROWSER_CONFIG = AGENT_BROWSER_CONFIG_PATH;
    return {
      env: projected,
      extraArgs: projectWindowsPathArgs(projected, inspected.filtered),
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

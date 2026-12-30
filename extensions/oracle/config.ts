import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

const CONFIG_DIR_NAME = ".pi";
export const MAX_TIMER_MS = 2_147_483_647;

/** The configuration tree contains only JSON-like objects, arrays, and primitives. */
function deepFreeze<T extends object>(value: T): T {
  for (const child of Object.values(value) as unknown[]) {
    if (child !== null && typeof child === "object") {
      deepFreeze(child);
    }
  }
  return Object.freeze(value);
}

export function expandHomePath(value: string, home: string): string {
  if (value === "~") {
    return home;
  }
  if (value.startsWith("~/") || (process.platform === "win32" && value.startsWith("~\\"))) {
    return join(home, value.slice(2));
  }
  return value;
}

/** Matches Pi's agent directory without importing host peers into the standalone worker. */
function getAgentDir(): string {
  const fromEnv = process.env["PI_CODING_AGENT_DIR"]?.trim();
  if (fromEnv !== undefined && fromEnv !== "") {
    return resolve(expandHomePath(fromEnv, homedir()));
  }
  return join(homedir(), CONFIG_DIR_NAME, "agent");
}

export const ORACLE_PROVIDERS = ["chatgpt", "grok"] as const;
export type OracleProvider = (typeof ORACLE_PROVIDERS)[number];

/** Real power tiers exposed by ChatGPT's model picker (0..4). */
export const CHATGPT_TIERS = ["instant", "medium", "high", "extra_high", "pro"] as const;
export type ChatGptTier = (typeof CHATGPT_TIERS)[number];

/** Real selectable modes exposed by Grok's model menu. */
export const GROK_MODES = ["auto", "fast", "expert", "build", "heavy"] as const;
export type GrokMode = (typeof GROK_MODES)[number];

export type OracleArchiveFormat = "tar.zst" | "tar.gz";

export interface ProviderSpec {
  provider: OracleProvider;
  label: string;
  url: string;
  archiveFormat: OracleArchiveFormat;
  maxArchiveBytes: number;
}

export const PROVIDER_SPECS: Readonly<Record<OracleProvider, ProviderSpec>> = deepFreeze({
  chatgpt: {
    provider: "chatgpt",
    label: "ChatGPT",
    url: "https://chatgpt.com/",
    archiveFormat: "tar.zst",
    // OpenAI Help Center: https://help.openai.com/en/articles/8555545-uploading-files-and-audio-to-chatgpt (512 MB per file)
    maxArchiveBytes: 512 * 1024 * 1024,
  },
  grok: {
    provider: "grok",
    label: "Grok",
    url: "https://grok.com/",
    archiveFormat: "tar.gz",
    // xAI Grok Website FAQ: https://docs.x.ai/grok/faq ("Most files (documents, images, code, audio): up to 150 MB per file")
    maxArchiveBytes: 150 * 1024 * 1024,
  },
});

export interface OracleConfig {
  defaults: {
    provider: OracleProvider;
    chatgptTier: ChatGptTier;
    grokMode: GrokMode;
  };
  browser: {
    runMode: "headless" | "headed";
    maxConcurrentJobs: number;
    idleTimeout: string;
    executablePath?: string;
    userAgent?: string;
    args: string[];
  };
  auth: {
    pollMs: number;
    timeoutMs: number;
  };
  worker: {
    pollMs: number;
    completionTimeoutMs: number;
  };
  artifacts: {
    capture: boolean;
  };
  cleanup: {
    completeJobRetentionMs: number;
    failedJobRetentionMs: number;
  };
}

export const DEFAULT_ORACLE_CONFIG: OracleConfig = deepFreeze({
  defaults: {
    provider: "chatgpt",
    chatgptTier: "pro",
    grokMode: "expert",
  },
  browser: {
    runMode: "headless",
    maxConcurrentJobs: 2,
    idleTimeout: "2m",
    args: ["--disable-blink-features=AutomationControlled"],
  },
  auth: {
    pollMs: 1_500,
    timeoutMs: 600_000,
  },
  worker: {
    pollMs: 4_000,
    completionTimeoutMs: 5_400_000,
  },
  artifacts: {
    capture: true,
  },
  cleanup: {
    completeJobRetentionMs: 14 * 24 * 60 * 60 * 1000,
    failedJobRetentionMs: 30 * 24 * 60 * 60 * 1000,
  },
});

export function normalizeProvider(value: unknown, fallback?: OracleProvider): OracleProvider {
  if (value === undefined) {
    if (fallback !== undefined) {
      return fallback;
    }
    throw new Error("Provider is required. Use chatgpt or grok.");
  }
  if (typeof value !== "string") {
    throw new Error("Provider must be a string (chatgpt or grok).");
  }
  const normalized = value.trim().toLowerCase();
  const matched = ORACLE_PROVIDERS.find((provider) => provider === normalized);
  if (matched === undefined) {
    throw new Error(`Unknown provider "${value}". Use chatgpt or grok.`);
  }
  return matched;
}

export function normalizeChatGptTier(value: unknown, fallback?: ChatGptTier): ChatGptTier {
  if (value === undefined) {
    if (fallback !== undefined) {
      return fallback;
    }
    throw new Error(`ChatGPT tier is required. Use one of: ${CHATGPT_TIERS.join(", ")}.`);
  }
  if (typeof value !== "string") {
    throw new Error(`ChatGPT tier must be a string (${CHATGPT_TIERS.join(", ")}).`);
  }
  const matched = CHATGPT_TIERS.find((tier) => tier === value);
  if (matched === undefined) {
    throw new Error(`Unknown ChatGPT tier "${value}". Use one of: ${CHATGPT_TIERS.join(", ")}.`);
  }
  return matched;
}

export function normalizeGrokMode(value: unknown, fallback?: GrokMode): GrokMode {
  if (value === undefined) {
    if (fallback !== undefined) {
      return fallback;
    }
    throw new Error(`Grok mode is required. Use one of: ${GROK_MODES.join(", ")}.`);
  }
  if (typeof value !== "string") {
    throw new Error(`Grok mode must be a string (${GROK_MODES.join(", ")}).`);
  }
  const normalized = value.trim().toLowerCase();
  const matched = GROK_MODES.find((mode) => mode === normalized);
  if (matched === undefined) {
    throw new Error(`Unknown Grok mode "${value}". Use one of: ${GROK_MODES.join(", ")}.`);
  }
  return matched;
}

export function getProviderSpec(provider: OracleProvider): ProviderSpec {
  return PROVIDER_SPECS[provider];
}

export function getOracleDataDir(agentDir?: string): string {
  const override = process.env["PI_ORACLE_DATA_DIR"]?.trim();
  if (override !== undefined && override !== "") {
    return resolve(override);
  }
  return join(agentDir ?? getAgentDir(), "oracle");
}

export function getOracleStateDir(agentDir?: string): string {
  return join(getOracleDataDir(agentDir), "state");
}

export function getOracleStatePath(provider: OracleProvider, agentDir?: string): string {
  return join(getOracleStateDir(agentDir), `${provider}.json`);
}

export function getOracleStateMetaPath(provider: OracleProvider, agentDir?: string): string {
  return join(getOracleStateDir(agentDir), `${provider}.meta.json`);
}

export function getOracleJobsDir(agentDir?: string): string {
  const override = process.env["PI_ORACLE_JOBS_DIR"]?.trim();
  if (override !== undefined && override !== "") {
    return resolve(override);
  }
  return join(getOracleDataDir(agentDir), "jobs");
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function hasErrorCode(error: unknown, code: string): boolean {
  return isRecord(error) && error["code"] === code;
}

function readJsonObject(filePath: string): Record<string, unknown> | undefined {
  let text: string;
  try {
    text = readFileSync(filePath, "utf8");
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) {
      return undefined;
    }
    throw new Error(`Could not read Oracle config ${filePath}.`, { cause: error });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
    throw new Error(`Invalid JSON in Oracle config ${filePath}: ${error.message}`, {
      cause: error,
    });
  }
  if (!isRecord(parsed)) {
    throw new Error(`Oracle config ${filePath} must contain a JSON object.`);
  }
  return parsed;
}

function positiveInt(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${field} must be a positive integer.`);
  }
  return value;
}

function timerMs(value: unknown, field: string): number {
  const ms = positiveInt(value, field);
  if (ms > MAX_TIMER_MS) {
    throw new Error(`${field} must not exceed ${MAX_TIMER_MS} ms.`);
  }
  return ms;
}

function nonNegativeInt(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${field} must be a non-negative integer.`);
  }
  return value;
}

function section(
  raw: Record<string, unknown>,
  name: keyof OracleConfig,
  source: string,
): Record<string, unknown> {
  const value = raw[name];
  if (value === undefined) {
    return {};
  }
  if (!isRecord(value)) {
    throw new Error(`${source}: ${name} must be an object.`);
  }
  return value;
}

function applySafeOverrides(
  config: OracleConfig,
  raw: Record<string, unknown>,
  source: string,
): void {
  const { defaults, worker, artifacts, cleanup } = config;
  const model = section(raw, "defaults", source);
  defaults.provider = normalizeProvider(model["provider"], defaults.provider);
  defaults.chatgptTier = normalizeChatGptTier(model["chatgptTier"], defaults.chatgptTier);
  defaults.grokMode = normalizeGrokMode(model["grokMode"], defaults.grokMode);

  const timing = section(raw, "worker", source);
  if (timing["pollMs"] !== undefined) {
    worker.pollMs = timerMs(timing["pollMs"], `${source}: worker.pollMs`);
  }
  if (timing["completionTimeoutMs"] !== undefined) {
    worker.completionTimeoutMs = timerMs(
      timing["completionTimeoutMs"],
      `${source}: worker.completionTimeoutMs`,
    );
  }

  const { capture } = section(raw, "artifacts", source);
  if (capture !== undefined) {
    if (typeof capture !== "boolean") {
      throw new Error(`${source}: artifacts.capture must be a boolean.`);
    }
    artifacts.capture = capture;
  }

  const retention = section(raw, "cleanup", source);
  if (retention["completeJobRetentionMs"] !== undefined) {
    cleanup.completeJobRetentionMs = nonNegativeInt(
      retention["completeJobRetentionMs"],
      `${source}: cleanup.completeJobRetentionMs`,
    );
  }
  if (retention["failedJobRetentionMs"] !== undefined) {
    cleanup.failedJobRetentionMs = nonNegativeInt(
      retention["failedJobRetentionMs"],
      `${source}: cleanup.failedJobRetentionMs`,
    );
  }
}

function browserString(value: unknown, message: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(message);
  }
  return value.trim();
}

function browserArgs(value: unknown, source: string): string[] {
  if (!Array.isArray(value) || !value.every((item: unknown) => typeof item === "string")) {
    throw new Error(`${source}: browser.args must be an array of strings.`);
  }
  return value;
}

function applyBrowserOverrides(
  config: OracleConfig,
  raw: Record<string, unknown>,
  source: string,
): void {
  const { browser } = config;
  const settings = section(raw, "browser", source);
  if (settings["runMode"] !== undefined) {
    if (settings["runMode"] !== "headless" && settings["runMode"] !== "headed") {
      throw new Error(`${source}: browser.runMode must be "headless" or "headed".`);
    }
    browser.runMode = settings["runMode"];
  }
  if (settings["maxConcurrentJobs"] !== undefined) {
    browser.maxConcurrentJobs = positiveInt(
      settings["maxConcurrentJobs"],
      `${source}: browser.maxConcurrentJobs`,
    );
  }
  if (settings["idleTimeout"] !== undefined) {
    browser.idleTimeout = browserString(
      settings["idleTimeout"],
      `${source}: browser.idleTimeout must be a non-empty string (e.g. "2m" or "0").`,
    );
  }
  if (settings["executablePath"] !== undefined) {
    const message = `${source}: browser.executablePath must be an absolute path.`;
    const path = browserString(settings["executablePath"], message);
    if (!isAbsolute(path)) {
      throw new Error(message);
    }
    browser.executablePath = path;
  }
  if (settings["userAgent"] !== undefined) {
    browser.userAgent = browserString(
      settings["userAgent"],
      `${source}: browser.userAgent must be a non-empty string.`,
    );
  }
  if (settings["args"] !== undefined) {
    browser.args = browserArgs(settings["args"], source);
  }
}

function applyPrivilegedOverrides(
  config: OracleConfig,
  raw: Record<string, unknown>,
  source: string,
): void {
  applyBrowserOverrides(config, raw, source);
  const { auth } = config;
  const settings = section(raw, "auth", source);
  if (settings["pollMs"] !== undefined) {
    auth.pollMs = timerMs(settings["pollMs"], `${source}: auth.pollMs`);
  }
  if (settings["timeoutMs"] !== undefined) {
    auth.timeoutMs = timerMs(settings["timeoutMs"], `${source}: auth.timeoutMs`);
  }
}

export interface LoadOracleConfigOptions {
  agentDir?: string;
  projectTrusted?: boolean;
}

export function loadOracleConfig(cwd: string, options: LoadOracleConfigOptions = {}): OracleConfig {
  const agentDir = options.agentDir ?? getAgentDir();
  const config: OracleConfig = {
    defaults: { ...DEFAULT_ORACLE_CONFIG.defaults },
    browser: { ...DEFAULT_ORACLE_CONFIG.browser, args: [...DEFAULT_ORACLE_CONFIG.browser.args] },
    auth: { ...DEFAULT_ORACLE_CONFIG.auth },
    worker: { ...DEFAULT_ORACLE_CONFIG.worker },
    artifacts: { ...DEFAULT_ORACLE_CONFIG.artifacts },
    cleanup: { ...DEFAULT_ORACLE_CONFIG.cleanup },
  };

  const globalPath = join(agentDir, "oracle.json");
  const globalConfig = readJsonObject(globalPath);
  if (globalConfig) {
    applySafeOverrides(config, globalConfig, globalPath);
    applyPrivilegedOverrides(config, globalConfig, globalPath);
  }

  if (options.projectTrusted === true) {
    const projectPath = join(cwd, CONFIG_DIR_NAME, "oracle.json");
    const projectConfig = readJsonObject(projectPath);
    if (projectConfig) {
      applySafeOverrides(config, projectConfig, projectPath);
    }
  }

  return config;
}

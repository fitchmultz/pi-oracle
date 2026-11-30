import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

/** Matches Pi's CONFIG_DIR_NAME and getAgentDir() without pulling host peer deps into the standalone worker bundle. */
const CONFIG_DIR_NAME = ".pi";
function getAgentDir(): string {
  const fromEnv = process.env.PI_CODING_AGENT_DIR?.trim();
  if (fromEnv) {
    if (fromEnv === "~") return homedir();
    if (fromEnv.startsWith("~/")) return resolve(join(homedir(), fromEnv.slice(2)));
    return resolve(fromEnv);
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

export const PROVIDER_SPECS: Readonly<Record<OracleProvider, ProviderSpec>> = Object.freeze({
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

export const DEFAULT_ORACLE_CONFIG: OracleConfig = {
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
};

function normalizeLookupKey(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[_-]+/g, " ")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ");
}

const PROVIDER_ALIASES: Readonly<Record<string, OracleProvider>> = {
  chatgpt: "chatgpt",
  "chat gpt": "chatgpt",
  openai: "chatgpt",
  grok: "grok",
  xai: "grok",
  "x ai": "grok",
};

const CHATGPT_TIER_ALIASES: Readonly<Record<string, ChatGptTier>> = {
  instant: "instant",
  "instant auto switch": "instant",
  "instant auto switch to thinking enabled": "instant",
  medium: "medium",
  light: "medium",
  standard: "medium",
  thinking: "medium",
  "thinking light": "medium",
  "thinking standard": "medium",
  high: "high",
  extended: "high",
  "thinking extended": "high",
  "extra high": "extra_high",
  heavy: "extra_high",
  "thinking heavy": "extra_high",
  pro: "pro",
  "6 pro": "pro",
  "gpt 6 pro": "pro",
  "pro standard": "pro",
  "pro extended": "pro",
};

const GROK_MODE_ALIASES: Readonly<Record<string, GrokMode>> = {
  auto: "auto",
  fast: "fast",
  expert: "expert",
  build: "build",
  heavy: "heavy",
  "supergrok heavy": "heavy",
};

export function normalizeProvider(value: unknown, fallback?: OracleProvider): OracleProvider {
  if (value === undefined) {
    if (fallback) return fallback;
    throw new Error("Provider is required. Use chatgpt or grok.");
  }
  if (typeof value !== "string") {
    throw new Error("Provider must be a string (chatgpt or grok).");
  }
  const matched = PROVIDER_ALIASES[normalizeLookupKey(value)];
  if (!matched) {
    throw new Error(`Unknown provider "${value}". Use chatgpt or grok.`);
  }
  return matched;
}

export function normalizeChatGptTier(value: unknown, fallback?: ChatGptTier): ChatGptTier {
  if (value === undefined) {
    if (fallback) return fallback;
    throw new Error(`ChatGPT tier is required. Use one of: ${CHATGPT_TIERS.join(", ")}.`);
  }
  if (typeof value !== "string") {
    throw new Error(`ChatGPT tier must be a string (${CHATGPT_TIERS.join(", ")}).`);
  }
  const matched = CHATGPT_TIER_ALIASES[normalizeLookupKey(value)];
  if (!matched) {
    throw new Error(`Unknown ChatGPT tier "${value}". Use one of: ${CHATGPT_TIERS.join(", ")}.`);
  }
  return matched;
}

export function normalizeGrokMode(value: unknown, fallback?: GrokMode): GrokMode {
  if (value === undefined) {
    if (fallback) return fallback;
    throw new Error(`Grok mode is required. Use one of: ${GROK_MODES.join(", ")}.`);
  }
  if (typeof value !== "string") {
    throw new Error(`Grok mode must be a string (${GROK_MODES.join(", ")}).`);
  }
  const matched = GROK_MODE_ALIASES[normalizeLookupKey(value)];
  if (!matched) {
    throw new Error(`Unknown Grok mode "${value}". Use one of: ${GROK_MODES.join(", ")}.`);
  }
  return matched;
}

export function getProviderSpec(provider: OracleProvider): ProviderSpec {
  return PROVIDER_SPECS[provider];
}

export function getOracleDataDir(agentDir?: string): string {
  const override = process.env.PI_ORACLE_DATA_DIR?.trim();
  if (override) return resolve(override);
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
  const override = process.env.PI_ORACLE_JOBS_DIR?.trim();
  if (override) return resolve(override);
  return join(getOracleDataDir(agentDir), "jobs");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readJsonObject(filePath: string): Record<string, unknown> | undefined {
  if (!existsSync(filePath)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid JSON in Oracle config ${filePath}: ${message}`);
  }
  if (!isRecord(parsed)) {
    throw new Error(`Oracle config ${filePath} must contain a JSON object.`);
  }
  return parsed;
}

function positiveInt(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new Error(`${field} must be a positive integer.`);
  }
  return value;
}

function nonNegativeInt(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error(`${field} must be a non-negative integer.`);
  }
  return value;
}

function applySafeOverrides(target: OracleConfig, raw: Record<string, unknown>, source: string): void {
  if (raw.defaults !== undefined) {
    if (!isRecord(raw.defaults)) throw new Error(`${source}: defaults must be an object.`);
    if (raw.defaults.provider !== undefined) {
      target.defaults.provider = normalizeProvider(raw.defaults.provider);
    }
    const rawTier = raw.defaults.chatgptTier ?? raw.defaults.preset;
    if (rawTier !== undefined) {
      target.defaults.chatgptTier = normalizeChatGptTier(rawTier);
    }
    if (raw.defaults.grokMode !== undefined) {
      target.defaults.grokMode = normalizeGrokMode(raw.defaults.grokMode);
    }
  }

  if (raw.worker !== undefined) {
    if (!isRecord(raw.worker)) throw new Error(`${source}: worker must be an object.`);
    if (raw.worker.pollMs !== undefined) {
      target.worker.pollMs = positiveInt(raw.worker.pollMs, `${source}: worker.pollMs`);
    }
    if (raw.worker.completionTimeoutMs !== undefined) {
      target.worker.completionTimeoutMs = positiveInt(
        raw.worker.completionTimeoutMs,
        `${source}: worker.completionTimeoutMs`,
      );
    }
  }

  if (raw.artifacts !== undefined) {
    if (!isRecord(raw.artifacts)) throw new Error(`${source}: artifacts must be an object.`);
    if (raw.artifacts.capture !== undefined) {
      if (typeof raw.artifacts.capture !== "boolean") {
        throw new Error(`${source}: artifacts.capture must be a boolean.`);
      }
      target.artifacts.capture = raw.artifacts.capture;
    }
  }

  if (raw.cleanup !== undefined) {
    if (!isRecord(raw.cleanup)) throw new Error(`${source}: cleanup must be an object.`);
    if (raw.cleanup.completeJobRetentionMs !== undefined) {
      target.cleanup.completeJobRetentionMs = nonNegativeInt(
        raw.cleanup.completeJobRetentionMs,
        `${source}: cleanup.completeJobRetentionMs`,
      );
    }
    if (raw.cleanup.failedJobRetentionMs !== undefined) {
      target.cleanup.failedJobRetentionMs = nonNegativeInt(
        raw.cleanup.failedJobRetentionMs,
        `${source}: cleanup.failedJobRetentionMs`,
      );
    }
  }
}

function applyPrivilegedOverrides(target: OracleConfig, raw: Record<string, unknown>, source: string): void {
  if (raw.browser !== undefined) {
    if (!isRecord(raw.browser)) throw new Error(`${source}: browser must be an object.`);
    if (raw.browser.runMode !== undefined) {
      if (raw.browser.runMode !== "headless" && raw.browser.runMode !== "headed") {
        throw new Error(`${source}: browser.runMode must be "headless" or "headed".`);
      }
      target.browser.runMode = raw.browser.runMode;
    }
    if (raw.browser.maxConcurrentJobs !== undefined) {
      target.browser.maxConcurrentJobs = positiveInt(
        raw.browser.maxConcurrentJobs,
        `${source}: browser.maxConcurrentJobs`,
      );
    }
    if (raw.browser.idleTimeout !== undefined) {
      if (typeof raw.browser.idleTimeout !== "string" || !raw.browser.idleTimeout.trim()) {
        throw new Error(`${source}: browser.idleTimeout must be a non-empty string (e.g. "2m" or "0").`);
      }
      target.browser.idleTimeout = raw.browser.idleTimeout.trim();
    }
    if (raw.browser.executablePath !== undefined) {
      if (typeof raw.browser.executablePath !== "string" || !isAbsolute(raw.browser.executablePath.trim())) {
        throw new Error(`${source}: browser.executablePath must be an absolute path.`);
      }
      target.browser.executablePath = raw.browser.executablePath.trim();
    }
    if (raw.browser.userAgent !== undefined) {
      if (typeof raw.browser.userAgent !== "string" || !raw.browser.userAgent.trim()) {
        throw new Error(`${source}: browser.userAgent must be a non-empty string.`);
      }
      target.browser.userAgent = raw.browser.userAgent.trim();
    }
    if (raw.browser.args !== undefined) {
      if (!Array.isArray(raw.browser.args) || raw.browser.args.some((item) => typeof item !== "string")) {
        throw new Error(`${source}: browser.args must be an array of strings.`);
      }
      target.browser.args = [...raw.browser.args];
    }
  }

  if (raw.auth !== undefined) {
    if (!isRecord(raw.auth)) throw new Error(`${source}: auth must be an object.`);
    if (raw.auth.pollMs !== undefined) {
      target.auth.pollMs = positiveInt(raw.auth.pollMs, `${source}: auth.pollMs`);
    }
    const timeout = raw.auth.timeoutMs ?? raw.auth.bootstrapTimeoutMs;
    if (timeout !== undefined) {
      target.auth.timeoutMs = positiveInt(timeout, `${source}: auth.timeoutMs`);
    }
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

  const globalCandidates = [join(agentDir, "oracle.json"), join(agentDir, "extensions", "oracle.json")];
  for (const candidate of globalCandidates) {
    const raw = readJsonObject(candidate);
    if (raw) {
      applySafeOverrides(config, raw, candidate);
      applyPrivilegedOverrides(config, raw, candidate);
      break;
    }
  }

  if (options.projectTrusted === true) {
    const projectCandidates = [
      join(cwd, CONFIG_DIR_NAME, "oracle.json"),
      join(cwd, CONFIG_DIR_NAME, "extensions", "oracle.json"),
    ];
    for (const candidate of projectCandidates) {
      const raw = readJsonObject(candidate);
      if (raw) {
        applySafeOverrides(config, raw, candidate);
        break;
      }
    }
  }

  return config;
}

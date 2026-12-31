import defaultConfig from "../../platform-smoke.config.mjs";
/** @import { SmokeOptions } from "../../platform-smoke.config.mjs" */

const OPENROUTER_ERROR =
  "OpenRouter is unsupported by pi-oracle repository policy. Set PI_ORACLE_REAL_TEST_PROVIDER to a supported Pi provider.";

/** @type {Record<string, readonly string[]>} */
const LOCAL_AUTH_ENV_BY_PROVIDER = {
  opencode: ["OPENCODE_API_KEY"],
  cloudflare: ["CLOUDFLARE_API_KEY"],
  xiaomi: ["XIAOMI_API_KEY"],
};

/** @param {string | null | undefined} value */
function trimmed(value) {
  const text = value?.trim();
  return text === undefined || text === "" ? undefined : text;
}

/**
 * @param {string | undefined} value
 * @returns {boolean}
 */
export function truthyEnv(value) {
  return /^(1|true|yes|on)$/i.test(value?.trim() ?? "");
}

/**
 * @param {SmokeOptions} [config]
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function resolveSmokeProvider(config = defaultConfig, env = process.env) {
  const provider =
    trimmed(env["PI_ORACLE_REAL_TEST_PROVIDER"]) ??
    trimmed(config.realSmoke?.defaultProvider) ??
    defaultConfig.realSmoke.defaultProvider;
  if (provider.toLowerCase() === "openrouter") {
    throw new Error(OPENROUTER_ERROR);
  }
  return provider;
}

/**
 * @param {SmokeOptions} [config]
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function resolveSmokeModel(config = defaultConfig, env = process.env) {
  return (
    trimmed(env["PI_ORACLE_REAL_TEST_MODEL"]) ??
    trimmed(config.realSmoke?.defaultModel) ??
    defaultConfig.realSmoke.defaultModel
  );
}

/**
 * @param {string} provider
 * @param {SmokeOptions} [config]
 * @param {boolean} [includeLocal]
 * @returns {readonly string[]}
 */
export function authEnvNamesForProvider(provider, config = defaultConfig, includeLocal = false) {
  /** @type {Record<string, readonly string[]>} */
  const keys = config.realSmoke?.authEnvByProvider ?? defaultConfig.realSmoke.authEnvByProvider;
  if (Object.hasOwn(keys, provider)) {
    return keys[provider] ?? [];
  }
  if (includeLocal && Object.hasOwn(LOCAL_AUTH_ENV_BY_PROVIDER, provider)) {
    return LOCAL_AUTH_ENV_BY_PROVIDER[provider] ?? [];
  }
  return [];
}

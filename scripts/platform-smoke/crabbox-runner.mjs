/**
 * Thin Crabbox CLI wrapper for pi-oracle's local platform smoke targets.
 */

import { spawn } from "node:child_process";
import { stopSmokeChildren, trackSmokeChild, USE_PROCESS_GROUP } from "../smoke-process.mjs";

/** @import { SmokeOptions } from "../../platform-smoke.config.mjs" */
/** @typedef {{stdout: string, stderr: string, code: number, signal: NodeJS.Signals | null, timedOut: boolean}} CrabboxResult */

const CRABBOX_BIN = nonempty(process.env["PI_ORACLE_SMOKE_CRABBOX"]) ?? "crabbox";
const ABORT_SIGKILL_MS = 5_000;

let aborted = false;

/** @type {Set<ReturnType<typeof trackSmokeChild>>} */
const activeChildren = new Set();

/** @type {Set<Promise<void>>} */
const pendingWarmups = new Set();

/** @type {Map<string, { config: SmokeOptions, targetName: string, leaseId: string }>} */
const activeLeases = new Map();

/** @type {Map<string, Promise<CrabboxResult>>} */
const inFlightStops = new Map();

/**
 * @param {string} targetName
 * @param {string} leaseId
 */
function leaseKey(targetName, leaseId) {
  return `${targetName}:${leaseId}`;
}

/** @param {string | null | undefined} value */
export function nonempty(value) {
  return value === "" || value === null ? undefined : value;
}

export function isAborted() {
  return aborted;
}

/** @param {string} name */
function env(name) {
  return process.env[name] ?? "";
}

/**
 * @param {string[]} args
 * @param {{timeout?: number, allowDuringAbort?: boolean}} [opts]
 * @returns {Promise<CrabboxResult>}
 */
export async function execCrabbox(args, opts = {}) {
  const isCleanup = opts.allowDuringAbort === true;
  if (aborted && !isCleanup) {
    return {
      stdout: "",
      stderr: "[platform-smoke] crabbox command aborted",
      code: 130,
      signal: "SIGTERM",
      timedOut: false,
    };
  }
  const child = spawn(CRABBOX_BIN, args, {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, CRABBOX_SYNC_GIT_SEED: "false" },
    detached: USE_PROCESS_GROUP,
  });
  const timeoutMs = opts.timeout ?? 0;
  const tracked = trackSmokeChild(child, timeoutMs, 10_000);
  if (!isCleanup) {
    activeChildren.add(tracked);
  }
  /** @type {Buffer[]} */
  const stdoutChunks = [];
  /** @type {Buffer[]} */
  const stderrChunks = [];
  child.stdout.on("data", (/** @type {Buffer} */ chunk) => stdoutChunks.push(chunk));
  child.stderr.on("data", (/** @type {Buffer} */ chunk) => stderrChunks.push(chunk));
  try {
    const { code, signal, error, timedOut } = await tracked.done;
    let stderr = Buffer.concat(stderrChunks).toString();
    let exitCode = 1;
    if (timedOut) {
      stderr += `\n[platform-smoke] crabbox command timed out after ${timeoutMs}ms\n`;
      exitCode = 124;
    } else if (error === undefined) {
      exitCode = code ?? (signal === null ? 0 : 1);
    }
    return {
      stdout: Buffer.concat(stdoutChunks).toString(),
      stderr: error === undefined ? stderr : `${stderr}\n${error.message}`.trim(),
      code: exitCode,
      signal: error === undefined ? signal : null,
      timedOut,
    };
  } finally {
    activeChildren.delete(tracked);
  }
}

/**
 * @param {string} targetName
 * @param {SmokeOptions} [config]
 */
export function buildTargetBaseArgs(targetName, config = {}) {
  switch (targetName) {
    case "macos": {
      const host = nonempty(env("PI_ORACLE_SMOKE_MAC_HOST")) ?? "localhost";
      const port = nonempty(env("PI_ORACLE_SMOKE_MAC_PORT")) ?? "22";
      const user = nonempty(env("PI_ORACLE_SMOKE_MAC_USER")) ?? env("USER");
      const workRoot =
        nonempty(env("PI_ORACLE_SMOKE_MAC_WORK_ROOT")) ??
        `/Users/${env("USER")}/crabbox/${config.packageName ?? "pi-oracle"}`;
      return [
        "--provider",
        "ssh",
        "--target",
        "macos",
        "--static-host",
        host,
        "--static-user",
        user,
        "--static-port",
        port,
        "--static-work-root",
        workRoot,
      ];
    }
    case "ubuntu": {
      const image = ubuntuImage(config);
      return [
        "--provider",
        "local-container",
        "--target",
        "linux",
        "--local-container-image",
        image,
      ];
    }
    default:
      throw new Error(`unknown target: ${targetName}`);
  }
}

/** @param {SmokeOptions} config */
export function ubuntuImage(config) {
  return (
    nonempty(env("PI_ORACLE_SMOKE_UBUNTU_IMAGE")) ??
    nonempty(config.ubuntuContainerImage) ??
    "pi-oracle-platform-smoke:node26.15.1"
  );
}

/** @param {string} output */
function parseLeaseId(output) {
  return output.match(/\bleased\s+(\S+)/)?.[1] ?? output.match(/\blease=(\S+)/)?.[1] ?? null;
}

/**
 * @param {SmokeOptions} config
 * @param {string} targetName
 * @param {string} slug
 */
export async function warmupLease(config, targetName, slug) {
  if (aborted) {
    return {
      ok: false,
      stdout: "",
      stderr: "[platform-smoke] warmup aborted",
      code: 130,
      signal: /** @type {NodeJS.Signals} */ ("SIGTERM"),
      timedOut: false,
      leaseId: slug,
    };
  }
  const args = ["warmup", ...buildTargetBaseArgs(targetName, config), "--slug", slug, "--keep"];
  if (targetName === "macos") {
    args.push("--reclaim");
  }
  console.log(`  [crabbox] ${args.join(" ")}`);

  const runWarmup = async () => {
    const result = await execCrabbox(args, { timeout: 300_000 });
    const parsedLeaseId = parseLeaseId(result.stdout) ?? parseLeaseId(result.stderr);
    const leaseId = parsedLeaseId ?? slug;
    const ok = !aborted && !result.timedOut && result.code === 0;
    if (ok || parsedLeaseId !== null || aborted) {
      activeLeases.set(leaseKey(targetName, leaseId), { config, targetName, leaseId });
    }
    return {
      ok,
      ...result,
      leaseId,
    };
  };

  const warmupPromise = runWarmup();
  const settleToken = warmupPromise.then(
    () => undefined,
    () => undefined,
  );
  pendingWarmups.add(settleToken);
  try {
    return await warmupPromise;
  } finally {
    pendingWarmups.delete(settleToken);
  }
}

/**
 * @param {SmokeOptions} config
 * @param {string} targetName
 * @param {string} leaseId
 * @param {string} command
 * @param {{allowEnvNames?: string[] | undefined, sync?: boolean | undefined, timeout?: number}} [opts]
 */
export async function runOnLease(config, targetName, leaseId, command, opts = {}) {
  const args = ["run", ...buildTargetBaseArgs(targetName, config), "--id", leaseId];
  if (targetName === "macos") {
    args.push("--reclaim");
  }
  for (const name of opts.allowEnvNames ?? []) {
    args.push("--allow-env", name);
  }
  if (opts.sync === false) {
    args.push("--no-sync");
  } else {
    args.push("--fresh-sync");
  }
  args.push("--shell", command);
  console.log(
    `  [crabbox] run ${targetName} ${opts.sync === false ? "--no-sync" : "--fresh-sync"} ...`,
  );
  return execCrabbox(args, { timeout: opts.timeout ?? 900_000 });
}

/**
 * @param {SmokeOptions} config
 * @param {string} targetName
 * @param {string} leaseId
 */
export async function stopLease(config, targetName, leaseId) {
  const key = leaseKey(targetName, leaseId);
  const existing = inFlightStops.get(key);
  if (existing !== undefined) {
    return existing;
  }
  const args = ["stop", ...buildTargetBaseArgs(targetName, config), "--id", leaseId];
  console.log(`  [crabbox] ${args.join(" ")}`);
  const stopPromise = (async () => {
    try {
      return await execCrabbox(args, { timeout: 60_000, allowDuringAbort: true });
    } finally {
      activeLeases.delete(key);
      inFlightStops.delete(key);
    }
  })();
  inFlightStops.set(key, stopPromise);
  return stopPromise;
}

export async function stopOwnedLeases() {
  aborted = true;
  await stopSmokeChildren(activeChildren, ABORT_SIGKILL_MS);
  while (pendingWarmups.size > 0) {
    await Promise.allSettled(pendingWarmups);
  }
  while (activeLeases.size > 0 || inFlightStops.size > 0) {
    const leases = [...activeLeases.values()];
    activeLeases.clear();
    const stopPromises = leases.map(({ config, targetName, leaseId }) =>
      stopLease(config, targetName, leaseId),
    );
    await Promise.allSettled([...stopPromises, ...inFlightStops.values()]);
  }
}

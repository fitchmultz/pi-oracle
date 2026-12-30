/**
 * Thin Crabbox CLI wrapper for pi-oracle's local platform smoke targets.
 */

import { spawn } from "node:child_process";

/** @import { SmokeOptions } from "../../platform-smoke.config.mjs" */
/** @typedef {{stdout: string, stderr: string, code: number, signal: NodeJS.Signals | null, timedOut: boolean}} CrabboxResult */
/** @typedef {{ child: import("node:child_process").ChildProcess, exited: Promise<void>, isCleanup: boolean }} TrackedChild */

const CRABBOX_BIN = nonempty(process.env["PI_ORACLE_SMOKE_CRABBOX"]) ?? "crabbox";
const USE_PROCESS_GROUP = process.platform !== "win32";
const ABORT_SIGKILL_MS = 5_000;

let aborted = false;

/** @type {Set<TrackedChild>} */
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
 * @param {import("node:child_process").ChildProcess} child
 * @param {NodeJS.Signals} signal
 */
function signalChildTree(child, signal) {
  if (USE_PROCESS_GROUP && child.pid !== undefined) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Fall through to direct child signal if process group already exited.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // The child may have exited already.
  }
}

/**
 * @param {string[]} args
 * @param {{timeout?: number, allowDuringAbort?: boolean}} [opts]
 * @returns {Promise<CrabboxResult>}
 */
export function execCrabbox(args, opts = {}) {
  const isCleanup = opts.allowDuringAbort === true;
  if (aborted && !isCleanup) {
    return Promise.resolve({
      stdout: "",
      stderr: "[platform-smoke] crabbox command aborted",
      code: 130,
      signal: "SIGTERM",
      timedOut: false,
    });
  }
  return new Promise((resolve) => {
    const child = spawn(CRABBOX_BIN, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, CRABBOX_SYNC_GIT_SEED: "false" },
      detached: USE_PROCESS_GROUP,
    });
    /** @type {Buffer[]} */
    const stdoutChunks = [];
    /** @type {Buffer[]} */
    const stderrChunks = [];
    /** @type {NodeJS.Timeout | undefined} */
    let timeout;
    /** @type {NodeJS.Timeout | undefined} */
    let killTimeout;
    let timedOut = false;
    let settled = false;

    const clearTimers = () => {
      if (timeout) {
        clearTimeout(timeout);
        timeout = undefined;
      }
      if (killTimeout) {
        clearTimeout(killTimeout);
        killTimeout = undefined;
      }
    };

    /** @type {Promise<void>} */
    const exited = new Promise((resolveExit) => {
      /** @param {CrabboxResult} result */
      const finish = (result) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimers();
        activeChildren.delete(tracked);
        resolveExit(undefined);
        resolve(result);
      };

      child.on("error", (error) => {
        finish({
          stdout: Buffer.concat(stdoutChunks).toString(),
          stderr: `${Buffer.concat(stderrChunks).toString()}\n${error.message}`.trim(),
          code: timedOut ? 124 : 1,
          signal: null,
          timedOut,
        });
      });

      child.on("close", (code, signal) => {
        finish({
          stdout: Buffer.concat(stdoutChunks).toString(),
          stderr: Buffer.concat(stderrChunks).toString(),
          code: timedOut ? 124 : (code ?? (signal === null ? 0 : 1)),
          signal,
          timedOut,
        });
      });
    });

    /** @type {TrackedChild} */
    const tracked = { child, exited, isCleanup };
    activeChildren.add(tracked);

    if ((opts.timeout ?? 0) > 0) {
      timeout = setTimeout(() => {
        timedOut = true;
        stderrChunks.push(
          Buffer.from(
            `\n[platform-smoke] crabbox command timed out after ${String(opts.timeout)}ms\n`,
          ),
        );
        signalChildTree(child, "SIGTERM");
        killTimeout = setTimeout(() => {
          signalChildTree(child, "SIGKILL");
        }, 10_000);
        killTimeout.unref();
      }, opts.timeout);
    }

    child.stdout.on("data", (/** @type {Buffer} */ chunk) => stdoutChunks.push(chunk));
    child.stderr.on("data", (/** @type {Buffer} */ chunk) => stderrChunks.push(chunk));
  });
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

async function terminateRunningChildren() {
  const running = [...activeChildren].filter((entry) => !entry.isCleanup);
  if (running.length === 0) {
    return;
  }
  for (const entry of running) {
    signalChildTree(entry.child, "SIGTERM");
  }
  const killTimer = setTimeout(() => {
    for (const entry of running) {
      signalChildTree(entry.child, "SIGKILL");
    }
  }, ABORT_SIGKILL_MS);
  killTimer.unref();
  try {
    await Promise.allSettled(running.map((entry) => entry.exited));
  } finally {
    clearTimeout(killTimer);
  }
}

export async function stopOwnedLeases() {
  aborted = true;
  await terminateRunningChildren();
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

/**
 * Thin Crabbox CLI wrapper for pi-oracle's local platform smoke targets.
 */

import { spawn } from "node:child_process";

/** @import { SmokeOptions } from "../../platform-smoke.config.mjs" */
/** @typedef {{stdout: string, stderr: string, code: number, signal: NodeJS.Signals | null}} CrabboxResult */

const CRABBOX_BIN = nonempty(process.env.PI_ORACLE_SMOKE_CRABBOX) ?? "crabbox";

/** @param {string | null | undefined} value */
export function nonempty(value) {
  return value === "" || value === null ? undefined : value;
}

/** @param {string} name */
function env(name) {
  return process.env[name] ?? "";
}

/**
 * @param {string[]} args
 * @param {{timeout?: number}} [opts]
 * @returns {Promise<CrabboxResult>}
 */
export function execCrabbox(args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(CRABBOX_BIN, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, CRABBOX_SYNC_GIT_SEED: "false" },
    });
    /** @type {Buffer[]} */
    const stdoutChunks = [];
    /** @type {Buffer[]} */
    const stderrChunks = [];
    /** @type {NodeJS.Timeout | undefined} */
    let timeout;
    /** @type {NodeJS.Timeout | undefined} */
    let killTimeout;
    if ((opts.timeout ?? 0) > 0) {
      timeout = setTimeout(() => {
        stderrChunks.push(
          Buffer.from(
            `\n[platform-smoke] crabbox command timed out after ${String(opts.timeout)}ms\n`,
          ),
        );
        try {
          child.kill("SIGTERM");
        } catch {
          /* The child may have exited already. */
        }
        killTimeout = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            /* The child may have exited already. */
          }
        }, 10_000);
      }, opts.timeout);
    }
    child.stdout.on("data", (/** @type {Buffer} */ chunk) => stdoutChunks.push(chunk));
    child.stderr.on("data", (/** @type {Buffer} */ chunk) => stderrChunks.push(chunk));
    child.on("error", (error) => {
      if (timeout) {
        clearTimeout(timeout);
      }
      if (killTimeout) {
        clearTimeout(killTimeout);
      }
      resolve({
        stdout: Buffer.concat(stdoutChunks).toString(),
        stderr: `${Buffer.concat(stderrChunks).toString()}\n${error.message}`.trim(),
        code: 1,
        signal: null,
      });
    });
    child.on("close", (code, signal) => {
      if (timeout) {
        clearTimeout(timeout);
      }
      if (killTimeout) {
        clearTimeout(killTimeout);
      }
      resolve({
        stdout: Buffer.concat(stdoutChunks).toString(),
        stderr: Buffer.concat(stderrChunks).toString(),
        code: code ?? (signal === null ? 0 : 1),
        signal,
      });
    });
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
    "pi-oracle-platform-smoke:node24.22.3"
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
  const args = ["warmup", ...buildTargetBaseArgs(targetName, config), "--slug", slug, "--keep"];
  if (targetName === "macos") {
    args.push("--reclaim");
  }
  console.log(`  [crabbox] ${args.join(" ")}`);
  const result = await execCrabbox(args, { timeout: 300_000 });
  return {
    ok: result.code === 0,
    ...result,
    leaseId: parseLeaseId(result.stdout) ?? parseLeaseId(result.stderr) ?? slug,
  };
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
  const args = ["stop", ...buildTargetBaseArgs(targetName, config), "--id", leaseId];
  console.log(`  [crabbox] ${args.join(" ")}`);
  return execCrabbox(args, { timeout: 60_000 });
}

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { link, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, win32 } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { isRecord } from "./config.ts";

export interface ProcessLockInfo {
  pid: number;
  startToken: string;
  nonce: string;
  acquiredAt: string;
}

const TERM_ESCALATION_MS = 5_000;
// Allow for cold PowerShell startup while bounding both process identity queries.
const IDENTITY_QUERY_LIMITS = { timeout: 3_000, maxBuffer: 4096 };

export function hasErrorCode(error: unknown, code: string): boolean {
  return isRecord(error) && error.code === code;
}

type ProcessIdentity =
  | { status: "missing" }
  | { status: "verified"; token: string }
  | { status: "unavailable" };

/** A failed start-time query is not proof that a PID exited. */
export async function getProcessIdentity(
  pid: number | undefined,
  signal?: AbortSignal,
): Promise<ProcessIdentity> {
  if (pid === undefined || !isProcessAlive(pid)) {
    return { status: "missing" };
  }
  const token = signal?.aborted === true ? undefined : await readProcessStartToken(pid, signal);
  if (token !== undefined && token !== "") {
    return { status: "verified", token };
  }
  return isProcessAlive(pid) ? { status: "unavailable" } : { status: "missing" };
}

async function linuxStartToken(pid: number, signal?: AbortSignal): Promise<string | undefined> {
  try {
    const statText = await readFile(`/proc/${pid}/stat`, { encoding: "utf8", signal });
    const closeParen = statText.lastIndexOf(")");
    if (closeParen === -1) {
      return undefined;
    }
    const fields = statText
      .slice(closeParen + 2)
      .trim()
      .split(/\s+/);
    // Field 22 (starttime) is index 19 after the comm field.
    const startTicks = fields[19];
    return startTicks !== undefined && /^\d+$/.test(startTicks) ? `linux:${startTicks}` : undefined;
  } catch {
    return undefined;
  }
}

async function readProcessStartToken(
  pid: number,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (process.platform === "linux") {
    return linuxStartToken(pid, signal);
  }
  if (process.platform === "win32") {
    const powershell = win32.join(
      process.env.SystemRoot ?? "C:\\Windows",
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    );
    try {
      const { stdout } = await promisify(execFile)(
        powershell,
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`,
        ],
        {
          encoding: "utf8",
          ...IDENTITY_QUERY_LIMITS,
          windowsHide: true,
          signal,
        },
      );
      const ticks = stdout.trim();
      return /^\d+$/.test(ticks) ? `win32:${ticks}` : undefined;
    } catch {
      return undefined;
    }
  }

  try {
    const { stdout } = await promisify(execFile)("ps", ["-p", String(pid), "-o", "lstart="], {
      encoding: "utf8",
      env: { ...process.env, TZ: "UTC", LC_ALL: "C" },
      ...IDENTITY_QUERY_LIMITS,
      signal,
    });
    const out = stdout.trim();
    return out !== "" ? `ps-utc:${out.replace(/\s+/g, " ")}` : undefined;
  } catch {
    return undefined;
  }
}

function isProcessAlive(pid: number | undefined): boolean {
  if (pid === undefined || !Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !hasErrorCode(error, "ESRCH");
  }
}

export async function trackedProcessState(
  pid: number | undefined,
  expectedStartToken: string | undefined,
): Promise<"alive" | "dead" | "unknown"> {
  const token =
    typeof expectedStartToken === "string" && expectedStartToken.length > 0
      ? expectedStartToken
      : undefined;
  if (token === undefined) {
    return isProcessAlive(pid) ? "unknown" : "dead";
  }
  const actual = await getProcessIdentity(pid);
  if (actual.status === "missing") {
    return "dead";
  }
  if (actual.status === "unavailable") {
    return "unknown";
  }
  return actual.token === token ? "alive" : "dead";
}

/** Only a verified match may receive a signal. */
export async function isTrackedProcessAlive(
  pid: number | undefined,
  expectedStartToken: string | undefined,
): Promise<boolean> {
  return (await trackedProcessState(pid, expectedStartToken)) === "alive";
}

interface LockOwner {
  pid?: number;
  startToken?: string;
  nonce?: unknown;
}

// Missing files and unreadable/malformed owners are distinct during stale lock reclaim.
function readLock(path: string): LockOwner | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!isRecord(value)) {
      return {};
    }
    const owner: LockOwner = { nonce: value.nonce };
    if (typeof value.pid === "number") {
      owner.pid = value.pid;
    }
    if (typeof value.startToken === "string") {
      owner.startToken = value.startToken;
    }
    return owner;
  } catch (error) {
    return hasErrorCode(error, "ENOENT") ? undefined : {};
  }
}

export async function isLockHeld(path: string): Promise<boolean> {
  const owner = readLock(path);
  return owner !== undefined && (await trackedProcessState(owner.pid, owner.startToken)) !== "dead";
}

async function tryLink(tempPath: string, target: string): Promise<boolean> {
  try {
    await link(tempPath, target);
    return true;
  } catch (error) {
    if (hasErrorCode(error, "EEXIST")) {
      return false;
    }
    throw error;
  }
}

async function removeDeadReclaimer(reclaimPath: string): Promise<void> {
  const reclaimer = readLock(reclaimPath);
  if (!reclaimer || (await trackedProcessState(reclaimer.pid, reclaimer.startToken)) !== "dead") {
    return;
  }
  const current = readLock(reclaimPath);
  if (current && current.nonce === reclaimer.nonce) {
    await rm(reclaimPath, { force: true }).catch(() => undefined);
  }
}

async function replaceDeadLock(
  lockPath: string,
  tempPath: string,
  reclaimPath: string,
): Promise<boolean> {
  try {
    const recheck = readLock(lockPath);
    if (recheck) {
      if ((await trackedProcessState(recheck.pid, recheck.startToken)) !== "dead") {
        return false;
      }
      await rm(lockPath, { force: true });
    }
    // Publish before dropping the mutex. A normal acquirer may have won the unlink/link gap.
    await link(tempPath, lockPath);
    return true;
  } catch (error) {
    if (hasErrorCode(error, "EEXIST")) {
      return false;
    }
    throw error;
  } finally {
    await rm(reclaimPath, { force: true }).catch(() => undefined);
  }
}

export async function acquireExclusiveProcessLock(
  lockPath: string,
): Promise<ProcessLockInfo | undefined> {
  await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });
  if (await isLockHeld(lockPath)) {
    return undefined;
  }

  const self = await getProcessIdentity(process.pid);
  if (self.status !== "verified") {
    throw new Error("Could not establish Oracle lock owner process identity.");
  }
  const info: ProcessLockInfo = {
    pid: process.pid,
    startToken: self.token,
    nonce: randomUUID(),
    acquiredAt: new Date().toISOString(),
  };
  const tempPath = `${lockPath}.tmp-${process.pid}-${info.nonce.slice(0, 8)}`;
  const reclaimPath = `${lockPath}.reclaim`;
  try {
    await writeFile(tempPath, `${JSON.stringify(info, null, 2)}\n`, { mode: 0o600 });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      // link() publishes a complete lock file without an empty-file window.
      if (await tryLink(tempPath, lockPath)) {
        return info;
      }
      if (await isLockHeld(lockPath)) {
        return undefined;
      }

      // Serialize stale-lock reclaim so two reclaimers never unlink a newly acquired lock.
      if (await tryLink(tempPath, reclaimPath)) {
        return (await replaceDeadLock(lockPath, tempPath, reclaimPath)) ? info : undefined;
      }
      await removeDeadReclaimer(reclaimPath);
    }
    return undefined;
  } finally {
    await rm(tempPath, { force: true }).catch(() => undefined);
  }
}

export async function releaseExclusiveProcessLock(lockPath: string, nonce: string): Promise<void> {
  try {
    const existing = readLock(lockPath);
    if (existing?.nonce === nonce) {
      await rm(lockPath, { force: true });
    }
  } catch {
    // Already removed or unreadable.
  }
}

export async function workerStartToken(
  pid: number,
  signal?: AbortSignal,
  retryMs = 150,
): Promise<string> {
  let identity = await getProcessIdentity(pid, signal);
  if (process.platform === "win32") {
    for (let retry = 0; identity.status === "unavailable" && retry < 2; retry += 1) {
      signal?.throwIfAborted();
      await sleep(retryMs, undefined, { signal });
      identity = await getProcessIdentity(pid, signal);
    }
  }
  signal?.throwIfAborted();
  if (identity.status !== "verified") {
    throw new Error("Could not establish Oracle worker process identity.");
  }
  return identity.token;
}

async function waitForWorkerExit(pid: number, timeoutMs: number, pollMs = 50): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) {
      return true;
    }
    await sleep(pollMs);
  }
  return !isProcessAlive(pid);
}

export async function stopTrackedWorker(
  pid: number,
  startToken: string,
  pollMs: number,
  isTerminal: () => boolean,
): Promise<void> {
  if (!(await isTrackedProcessAlive(pid, startToken))) {
    return;
  }
  // On Windows SIGTERM terminates the worker immediately, bypassing cleanup.
  if (process.platform !== "win32") {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // Process may have exited between check and signal.
    }
  }

  const exited = await waitForWorkerExit(pid, TERM_ESCALATION_MS, pollMs);
  if (exited || !(await isTrackedProcessAlive(pid, startToken)) || isTerminal()) {
    return;
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Ignore race.
  }
  await waitForWorkerExit(pid, 2_000, pollMs);
}

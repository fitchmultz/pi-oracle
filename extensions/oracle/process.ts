import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, unlinkSync } from "node:fs";
import { link, mkdir, readFile, rm } from "node:fs/promises";
import { dirname, win32 } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { hasErrorCode, isRecord } from "./config.ts";
import { syncDirectory, writeNewSyncedFile } from "./persistence.ts";

export { hasErrorCode };

export interface ProcessLockInfo {
  pid: number;
  startToken: string;
  nonce: string;
  acquiredAt: string;
}

const TERM_ESCALATION_MS = 5_000;
const PROCESS_LOCK_RETRY_MS = 25;
// Conservative, unmeasured bound for a cold PowerShell startup.
const WINDOWS_IDENTITY_QUERY_LIMITS = { timeout: 3_000, maxBuffer: 4096 };

export function windowsPowerShellPath(): string {
  const systemRoot = process.env["SystemRoot"];
  return win32.join(
    systemRoot !== undefined && /^[A-Za-z]:[\\/]/u.test(systemRoot) ? systemRoot : "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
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
    try {
      const { stdout } = await promisify(execFile)(
        windowsPowerShellPath(),
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`,
        ],
        {
          encoding: "utf8",
          ...WINDOWS_IDENTITY_QUERY_LIMITS,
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

type LockReadResult =
  | { state: "missing" }
  | { state: "unreadable" }
  | { state: "ok"; pid: number; startToken: string | undefined; nonce: string };

// Missing files and unreadable/malformed owners are distinct during stale lock reclaim.
function readLock(path: string): LockReadResult {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    return { state: hasErrorCode(error, "ENOENT") ? "missing" : "unreadable" };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
    return { state: "unreadable" };
  }
  if (!isRecord(value)) {
    return { state: "unreadable" };
  }
  const { pid, startToken, nonce } = value;
  if (
    typeof pid !== "number" ||
    !Number.isSafeInteger(pid) ||
    pid <= 0 ||
    pid > 2_147_483_647 ||
    typeof nonce !== "string" ||
    nonce === "" ||
    (startToken !== undefined && (typeof startToken !== "string" || startToken === ""))
  ) {
    return { state: "unreadable" };
  }
  return { state: "ok", pid, startToken, nonce };
}

type LockStatus = "missing" | "dead" | "held" | "unreadable";

export type AcquireProcessLockResult =
  | { status: "acquired"; lock: ProcessLockInfo }
  | { status: "held" }
  | { status: "unreadable"; path: string };

export async function lockStatus(path: string): Promise<LockStatus> {
  const owner = readLock(path);
  if (owner.state === "missing") {
    return "missing";
  }
  if (owner.state === "unreadable") {
    return "unreadable";
  }
  return (await trackedProcessState(owner.pid, owner.startToken)) === "dead" ? "dead" : "held";
}

export async function isLockHeld(path: string): Promise<boolean> {
  const status = await lockStatus(path);
  return status === "held" || status === "unreadable";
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

function unlinkOwnedLock(path: string, nonce: string): boolean {
  const current = readLock(path);
  if (current.state !== "ok" || current.nonce !== nonce) {
    return false;
  }
  try {
    // No asynchronous gap after revalidating ownership. Main-lock reclaims are serialized.
    unlinkSync(path);
    return true;
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) {
      return false;
    }
    throw error;
  }
}

async function removeDeadReclaimer(reclaimPath: string): Promise<LockStatus> {
  const reclaimer = readLock(reclaimPath);
  if (reclaimer.state === "missing") {
    return "missing";
  }
  if (reclaimer.state === "unreadable") {
    return "unreadable";
  }
  if ((await trackedProcessState(reclaimer.pid, reclaimer.startToken)) !== "dead") {
    return "held";
  }
  unlinkOwnedLock(reclaimPath, reclaimer.nonce);
  return "dead";
}

async function replaceDeadLock(
  lockPath: string,
  tempPath: string,
  reclaimPath: string,
  nonce: string,
): Promise<"acquired" | "held" | "unreadable"> {
  try {
    const recheck = readLock(lockPath);
    if (recheck.state === "unreadable") {
      return "unreadable";
    }
    if (recheck.state === "ok") {
      if ((await trackedProcessState(recheck.pid, recheck.startToken)) !== "dead") {
        return "held";
      }
      const reclaimer = readLock(reclaimPath);
      if (
        reclaimer.state !== "ok" ||
        reclaimer.nonce !== nonce ||
        !unlinkOwnedLock(lockPath, recheck.nonce)
      ) {
        return "held";
      }
    }
    // Publish before dropping the mutex. A normal acquirer may have won the unlink/link gap.
    return (await tryLink(tempPath, lockPath)) ? "acquired" : "held";
  } finally {
    await releaseExclusiveProcessLock(reclaimPath, nonce);
  }
}

export async function tryAcquireExclusiveProcessLock(
  lockPath: string,
): Promise<AcquireProcessLockResult> {
  await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });
  const initial = await lockStatus(lockPath);
  if (initial === "held") {
    return { status: "held" };
  }
  if (initial === "unreadable") {
    return { status: "unreadable", path: lockPath };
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
  const tempPath = `${lockPath}.tmp-${process.pid}-${info.nonce}`;
  const reclaimPath = `${lockPath}.reclaim`;
  try {
    await writeNewSyncedFile(tempPath, `${JSON.stringify(info, null, 2)}\n`);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      // link() publishes a complete lock file without an empty-file window.
      if (await tryLink(tempPath, lockPath)) {
        await syncDirectory(dirname(lockPath));
        return { status: "acquired", lock: info };
      }
      const current = await lockStatus(lockPath);
      if (current === "missing") {
        continue;
      }
      if (current === "held") {
        return { status: "held" };
      }
      if (current === "unreadable") {
        return { status: "unreadable", path: lockPath };
      }

      // Serialize stale-lock reclaim so two reclaimers never unlink a newly acquired lock.
      if (await tryLink(tempPath, reclaimPath)) {
        const replaced = await replaceDeadLock(lockPath, tempPath, reclaimPath, info.nonce);
        if (replaced === "acquired") {
          await syncDirectory(dirname(lockPath));
          return { status: "acquired", lock: info };
        }
        return replaced === "unreadable"
          ? { status: "unreadable", path: lockPath }
          : { status: "held" };
      }
      if ((await removeDeadReclaimer(reclaimPath)) === "unreadable") {
        return { status: "unreadable", path: reclaimPath };
      }
    }
    return { status: "held" };
  } catch (error) {
    await releaseExclusiveProcessLock(lockPath, info.nonce);
    throw error;
  } finally {
    await rm(tempPath, { force: true }).catch(() => undefined);
  }
}

export async function acquireExclusiveProcessLock(
  lockPath: string,
): Promise<ProcessLockInfo | undefined> {
  const result = await tryAcquireExclusiveProcessLock(lockPath);
  return result.status === "acquired" ? result.lock : undefined;
}

export async function waitForExclusiveProcessLock(
  lockPath: string,
  purpose: string,
  signal?: AbortSignal,
): Promise<ProcessLockInfo> {
  while (true) {
    signal?.throwIfAborted();
    const result = await tryAcquireExclusiveProcessLock(lockPath);
    if (result.status === "acquired") {
      return result.lock;
    }
    if (result.status === "unreadable") {
      throw new Error(`Oracle ${purpose} lock ${result.path} is unreadable or malformed.`);
    }
    await sleep(PROCESS_LOCK_RETRY_MS, undefined, { signal });
  }
}

export async function releaseExclusiveProcessLock(lockPath: string, nonce: string): Promise<void> {
  try {
    if (unlinkOwnedLock(lockPath, nonce)) {
      await syncDirectory(dirname(lockPath));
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

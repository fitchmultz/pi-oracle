import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { link, lstat, mkdir, readFile, rename, rm, watch, writeFile } from "node:fs/promises";
import { dirname, join, resolve, win32 } from "node:path";
import { scrubBrowserSubprocessEnv } from "./browser.ts";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import {
  getOracleJobsDir,
  type ChatGptTier,
  type GrokMode,
  type OracleConfig,
  type OracleProvider,
} from "./config.ts";
import type { DownloadedArtifact } from "./providers/types.ts";

export type OracleJobStatus = "queued" | "running" | "complete" | "failed" | "cancelled";

export type OracleJobPhase =
  | "queued"
  | "starting"
  | "verifying_auth"
  | "selecting_model"
  | "uploading"
  | "awaiting_response"
  | "downloading_artifacts"
  | "complete"
  | "failed"
  | "cancelled";

export interface OracleJob {
  id: string;
  provider: OracleProvider;
  tier?: ChatGptTier;
  mode?: GrokMode;
  status: OracleJobStatus;
  phase: OracleJobPhase;
  createdAt: string;
  startedAt?: string;
  updatedAt: string;
  completedAt?: string;
  cwd: string;
  sessionId?: string;
  sessionFile?: string;
  promptPath: string;
  archivePath?: string;
  archiveSha256?: string;
  archiveBytes?: number;
  archiveFileCount?: number;
  archiveDeletedAfterUpload?: boolean;
  responsePath: string;
  artifactsDir: string;
  artifacts: DownloadedArtifact[];
  artifactWarnings?: string[];
  workerLogPath: string;
  workerPid?: number;
  workerStartToken?: string;
  workerNonce?: string;
  followUpToJobId?: string;
  chatUrl?: string;
  conversationId?: string;
  error?: string;
  artifactsCapture: boolean;
  browserConfig: {
    runMode: "headless" | "headed";
    maxConcurrentJobs: number;
    idleTimeout: string;
    executablePath?: string;
    userAgent?: string;
    args: string[];
  };
  workerConfig: {
    pollMs: number;
    completionTimeoutMs: number;
  };
}

export interface ProcessLockInfo {
  pid: number;
  startToken: string;
  nonce: string;
  acquiredAt: string;
}

const TERMINAL_JOB_STATUSES = new Set<OracleJobStatus>(["complete", "failed", "cancelled"]);
const TERM_ESCALATION_MS = 5_000;
const LIVENESS_INTERVAL_MS = 15_000;

export function isTerminalStatus(status: OracleJobStatus): boolean {
  return TERMINAL_JOB_STATUSES.has(status);
}

export function getJobDir(jobId: string, agentDir?: string): string {
  return join(getOracleJobsDir(agentDir), `oracle-${jobId}`);
}

export function getJobJsonPath(jobDir: string): string {
  return join(jobDir, "job.json");
}

export function getCancelMarkerPath(jobDir: string): string {
  return join(jobDir, "cancel");
}

function getNotifiedMarkerPath(jobDir: string): string {
  return join(jobDir, "notified");
}

export function getWorkerLockPath(jobDir: string): string {
  return join(jobDir, "worker.lock");
}

export async function writeTextAtomic(filePath: string, text: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  await writeFile(tempPath, text, { mode: 0o600 });
  await rename(tempPath, filePath);
}

export async function writeJsonAtomic(filePath: string, value: unknown): Promise<void> {
  await writeTextAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

export function normalizeConversationKey(chatUrl?: string, conversationId?: string): string | undefined {
  if (chatUrl?.trim()) {
    try {
      const parsed = new URL(chatUrl.trim());
      const match = parsed.pathname.match(/\/(?:c|chat)\/([A-Za-z0-9_-]+)\/?$/i);
      if (match?.[1]) return match[1];
      if (conversationId?.trim()) return conversationId.trim();
      return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "");
    } catch {
      if (conversationId?.trim()) return conversationId.trim();
      return chatUrl.trim();
    }
  }
  return conversationId?.trim() || undefined;
}

export function readJobFromDir(jobDir: string): OracleJob | undefined {
  try {
    const parsed = JSON.parse(readFileSync(getJobJsonPath(jobDir), "utf8")) as Partial<OracleJob>;
    if (typeof parsed.id !== "string" || typeof parsed.status !== "string" || typeof parsed.provider !== "string") {
      return undefined;
    }
    return parsed as OracleJob;
  } catch {
    return undefined;
  }
}

export function readJob(jobId: string, agentDir?: string): OracleJob | undefined {
  return readJobFromDir(getJobDir(jobId, agentDir));
}

export function isJobNotified(jobDir: string): boolean {
  return existsSync(getNotifiedMarkerPath(jobDir));
}

export function isJobCancelRequested(jobDir: string): boolean {
  return existsSync(getCancelMarkerPath(jobDir));
}

/** Atomically claim one-time notification delivery using O_EXCL (`flag: "wx"`). */
export async function claimJobNotification(jobDir: string): Promise<boolean> {
  try {
    await writeFile(getNotifiedMarkerPath(jobDir), `${new Date().toISOString()}\n`, {
      flag: "wx",
      mode: 0o600,
    });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "EEXIST") return false;
    throw error;
  }
}

async function releaseJobNotificationClaim(jobDir: string): Promise<void> {
  await rm(getNotifiedMarkerPath(jobDir), { force: true }).catch(() => undefined);
}

type ProcessIdentity =
  | { status: "missing" }
  | { status: "verified"; token: string }
  | { status: "unavailable" };

/** A failed start-time query is not proof that a PID exited. */
export async function getProcessIdentity(
  pid: number | undefined,
  signal?: AbortSignal,
  legacy = false,
): Promise<ProcessIdentity> {
  if (pid === undefined || !isProcessAlive(pid)) return { status: "missing" };
  const token = signal?.aborted ? undefined : await readProcessStartToken(pid, signal, legacy);
  if (token) return { status: "verified", token };
  return isProcessAlive(pid) ? { status: "unavailable" } : { status: "missing" };
}

async function readProcessStartToken(pid: number, signal?: AbortSignal, legacy = false): Promise<string | undefined> {
  if (process.platform === "linux") {
    try {
      const statText = await readFile(`/proc/${pid}/stat`, { encoding: "utf8", signal });
      const closeParen = statText.lastIndexOf(")");
      if (closeParen === -1) return undefined;
      const fields = statText.slice(closeParen + 2).trim().split(/\s+/);
      // Field 22 (starttime) is index 19 after the comm field.
      const startTicks = fields[19];
      return startTicks && /^\d+$/.test(startTicks) ? `linux:${startTicks}` : undefined;
    } catch {
      return undefined;
    }
  }

  if (process.platform === "win32") {
    const powershell = win32.join(
      process.env.SystemRoot ?? "C:\\Windows",
      "System32", "WindowsPowerShell", "v1.0", "powershell.exe",
    );
    try {
      const { stdout } = await promisify(execFile)(powershell, [
        "-NoProfile", "-NonInteractive", "-Command",
        `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`,
      ], {
        encoding: "utf8",
        // Conservative, unmeasured bound for a cold PowerShell startup.
        timeout: 3_000,
        maxBuffer: 4096,
        windowsHide: true,
        signal,
      });
      const ticks = stdout.trim();
      return /^\d+$/.test(ticks) ? `win32:${ticks}` : undefined;
    } catch {
      return undefined;
    }
  }

  try {
    const { stdout } = await promisify(execFile)("ps", ["-p", String(pid), "-o", "lstart="], {
      encoding: "utf8",
      env: legacy ? process.env : { ...process.env, TZ: "UTC", LC_ALL: "C" },
      signal,
    });
    const out = stdout.trim();
    return out ? `${legacy ? "ps" : "ps-utc"}:${out.replace(/\s+/g, " ")}` : undefined;
  } catch {
    return undefined;
  }
}

function isProcessAlive(pid: number | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return code !== "ESRCH";
  }
}

async function trackedProcessState(
  pid: number | undefined,
  expectedStartToken: string | undefined,
): Promise<"alive" | "dead" | "unknown"> {
  const token = typeof expectedStartToken === "string" && expectedStartToken.length > 0
    ? expectedStartToken
    : undefined;
  if (!token) return isProcessAlive(pid) ? "unknown" : "dead";
  // Legacy ps tokens depend on the caller's timezone and locale, so mismatches
  // cannot prove that the PID was reused.
  const legacy = process.platform !== "linux" && process.platform !== "win32" && token.startsWith("ps:");
  const actual = await getProcessIdentity(pid, undefined, legacy);
  if (actual.status === "missing") return "dead";
  if (actual.status === "unavailable") return "unknown";
  return actual.token === token ? "alive" : legacy ? "unknown" : "dead";
}

/** Only a verified match may receive a signal. */
export async function isTrackedProcessAlive(pid: number | undefined, expectedStartToken: string | undefined): Promise<boolean> {
  return await trackedProcessState(pid, expectedStartToken) === "alive";
}

export async function acquireExclusiveProcessLock(lockPath: string): Promise<ProcessLockInfo | undefined> {
  await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });
  const readLock = (path: string): Partial<ProcessLockInfo> | undefined => {
    try {
      return (JSON.parse(readFileSync(path, "utf8")) as Partial<ProcessLockInfo> | null) ?? {};
    } catch (error) {
      return (error as NodeJS.ErrnoException)?.code === "ENOENT" ? undefined : {};
    }
  };

  const owner = readLock(lockPath);
  if (owner && await trackedProcessState(owner.pid, owner.startToken) !== "dead") return undefined;

  const self = await getProcessIdentity(process.pid);
  if (self.status !== "verified") throw new Error("Could not establish Oracle lock owner process identity.");
  const info: ProcessLockInfo = {
    pid: process.pid,
    startToken: self.token,
    nonce: randomUUID(),
    acquiredAt: new Date().toISOString(),
  };
  const tempPath = `${lockPath}.tmp-${process.pid}-${info.nonce.slice(0, 8)}`;
  const reclaimPath = `${lockPath}.reclaim`;
  await writeFile(tempPath, `${JSON.stringify(info, null, 2)}\n`, { mode: 0o600 });

  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        // POSIX link() atomically publishes a complete lock file without an empty-file window.
        await link(tempPath, lockPath);
        return info;
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
        const existing = readLock(lockPath);
        if (existing && await trackedProcessState(existing.pid, existing.startToken) !== "dead") {
          return undefined;
        }

        // Serialize stale-lock reclaim via an atomic reclaim mutex so two reclaimers
        // can never unlink a newly-acquired lock.
        try {
          await link(tempPath, reclaimPath);
        } catch (reclaimErr) {
          if ((reclaimErr as NodeJS.ErrnoException)?.code !== "EEXIST") throw reclaimErr;
          const reclaimer = readLock(reclaimPath);
          if (reclaimer && await trackedProcessState(reclaimer.pid, reclaimer.startToken) === "dead") {
            const current = readLock(reclaimPath);
            if (current && current.nonce === reclaimer.nonce) {
              await rm(reclaimPath, { force: true }).catch(() => undefined);
            }
          }
          continue;
        }

        try {
          const recheck = readLock(lockPath);
          if (recheck) {
            if (await trackedProcessState(recheck.pid, recheck.startToken) !== "dead") return undefined;
            await rm(lockPath, { force: true });
          }
          // Publish before dropping the reclaim mutex. If a normal acquirer won the
          // gap between unlink and link, leave its new lock intact.
          await link(tempPath, lockPath);
          return info;
        } catch (publishErr) {
          if ((publishErr as NodeJS.ErrnoException)?.code !== "EEXIST") throw publishErr;
          return undefined;
        } finally {
          await rm(reclaimPath, { force: true }).catch(() => undefined);
        }
      }
    }
    return undefined;
  } finally {
    await rm(tempPath, { force: true }).catch(() => undefined);
  }
}

export async function releaseExclusiveProcessLock(lockPath: string, nonce: string): Promise<void> {
  try {
    const existing = JSON.parse(readFileSync(lockPath, "utf8")) as Partial<ProcessLockInfo>;
    if (existing.nonce === nonce) {
      await rm(lockPath, { force: true });
    }
  } catch {
    // Already removed or unreadable.
  }
}

export interface ListJobsOptions {
  agentDir?: string;
  cwd?: string;
  sessionId?: string;
  includeAllProjects?: boolean;
}

export function listJobs(options: ListJobsOptions = {}): OracleJob[] {
  const jobsRoot = getOracleJobsDir(options.agentDir);
  if (!existsSync(jobsRoot)) return [];

  let entries: string[];
  try {
    entries = readdirSync(jobsRoot);
  } catch {
    return [];
  }

  const targetCwd = options.cwd ? resolve(options.cwd) : undefined;
  const jobs: OracleJob[] = [];
  for (const name of entries) {
    if (!name.startsWith("oracle-")) continue;
    const job = readJobFromDir(join(jobsRoot, name));
    if (!job) continue;
    if (!options.includeAllProjects && targetCwd && resolve(job.cwd) !== targetCwd) continue;
    if (options.sessionId && job.sessionId !== options.sessionId) continue;
    jobs.push(job);
  }

  jobs.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id.localeCompare(a.id));
  return jobs;
}

export type JobLookupError =
  | { code: "job_not_found"; message: string }
  | { code: "ambiguous_job_id"; message: string; candidateJobIds: string[] };

export function resolveJobByIdOrPrefix(
  idOrPrefix: string,
  options: ListJobsOptions = {},
): { job: OracleJob } | { error: JobLookupError } {
  const needle = idOrPrefix.trim();
  const notFound = { error: { code: "job_not_found" as const, message: `Oracle job not found: ${idOrPrefix}` } };
  if (!needle) return notFound;

  const exact = readJob(needle, options.agentDir);
  if (exact) {
    if (!options.includeAllProjects && options.cwd && resolve(exact.cwd) !== resolve(options.cwd)) {
      return notFound;
    }
    return { job: exact };
  }

  const matches = listJobs(options).filter((job) => job.id.startsWith(needle));
  if (matches[0] && matches.length === 1) return { job: matches[0] };
  if (matches.length > 1) {
    const candidateJobIds = matches.slice(0, 5).map((job) => job.id);
    return {
      error: {
        code: "ambiguous_job_id",
        message: `Ambiguous job prefix "${needle}" matches ${matches.length} jobs: ${candidateJobIds.join(", ")}`,
        candidateJobIds,
      },
    };
  }
  return notFound;
}

export interface CreateJobInput {
  id?: string;
  provider: OracleProvider;
  tier?: ChatGptTier;
  mode?: GrokMode;
  cwd: string;
  sessionId?: string;
  sessionFile?: string;
  prompt: string;
  archivePath?: string;
  archiveSha256?: string;
  archiveBytes?: number;
  archiveFileCount?: number;
  followUpToJobId?: string;
  chatUrl?: string;
  conversationId?: string;
  config: OracleConfig;
  agentDir?: string;
}

export async function createJobRecord(input: CreateJobInput): Promise<{ job: OracleJob; jobDir: string }> {
  const id = input.id ?? randomUUID();
  const jobDir = getJobDir(id, input.agentDir);
  const logsDir = join(jobDir, "logs");
  const artifactsDir = join(jobDir, "artifacts");
  await mkdir(logsDir, { recursive: true, mode: 0o700 });
  await mkdir(artifactsDir, { recursive: true, mode: 0o700 });

  const promptPath = join(jobDir, "prompt.md");
  await writeFile(promptPath, input.prompt, { mode: 0o600 });

  const now = new Date().toISOString();
  const derivedConversationId = normalizeConversationKey(input.chatUrl, input.conversationId);
  const job: OracleJob = {
    id,
    provider: input.provider,
    tier: input.tier,
    mode: input.mode,
    status: "queued",
    phase: "queued",
    createdAt: now,
    updatedAt: now,
    cwd: resolve(input.cwd),
    sessionId: input.sessionId,
    sessionFile: input.sessionFile,
    promptPath,
    archivePath: input.archivePath,
    archiveSha256: input.archiveSha256,
    archiveBytes: input.archiveBytes,
    archiveFileCount: input.archiveFileCount,
    responsePath: join(jobDir, "response.md"),
    artifactsDir,
    artifacts: [],
    workerLogPath: join(logsDir, "worker.log"),
    followUpToJobId: input.followUpToJobId,
    chatUrl: input.chatUrl,
    conversationId: derivedConversationId,
    artifactsCapture: input.config.artifacts.capture,
    browserConfig: {
      runMode: input.config.browser.runMode,
      maxConcurrentJobs: input.config.browser.maxConcurrentJobs,
      idleTimeout: input.config.browser.idleTimeout,
      executablePath: input.config.browser.executablePath,
      userAgent: input.config.browser.userAgent,
      args: [...input.config.browser.args],
    },
    workerConfig: {
      pollMs: input.config.worker.pollMs,
      completionTimeoutMs: input.config.worker.completionTimeoutMs,
    },
  };

  await writeJsonAtomic(getJobJsonPath(jobDir), job);
  return { job, jobDir };
}

/**
 * Spawns a detached worker process and records its verified `(pid, startToken, nonce)`
 * into `job.json` before returning so cancel and reconciliation always have verified process identity.
 */
export async function spawnDetachedWorker(
  workerScriptPath: string,
  jobDir: string,
  options: { agentDir?: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal } = {},
): Promise<{ pid: number; startToken: string; nonce: string }> {
  options.signal?.throwIfAborted();
  const nonce = randomUUID();
  const child = spawn(process.execPath, [workerScriptPath, jobDir, "--wait-for-launch"], {
    detached: true,
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    env: scrubBrowserSubprocessEnv({
      ...process.env,
      ...(options.agentDir ? { PI_CODING_AGENT_DIR: options.agentDir } : {}),
      ...options.env,
      PI_ORACLE_WORKER_NONCE: nonce,
    }),
  });
  let started = false;
  try {
    await once(child, "spawn", { signal: options.signal });
    const pid = child.pid;
    if (!pid) throw new Error(`Failed to spawn detached Oracle worker for ${jobDir}`);

    let identity = await getProcessIdentity(pid, options.signal);
    if (process.platform === "win32") {
      for (let retry = 0; identity.status === "unavailable" && retry < 2; retry += 1) {
        options.signal?.throwIfAborted();
        await sleep(150, undefined, { signal: options.signal });
        identity = await getProcessIdentity(pid, options.signal);
      }
    }
    options.signal?.throwIfAborted();
    if (identity.status !== "verified") {
      throw new Error("Could not establish Oracle worker process identity.");
    }
    const startToken = identity.token;
    const current = readJobFromDir(jobDir);
    if (current?.status === "queued" && !current.workerPid) {
      await writeJsonAtomic(getJobJsonPath(jobDir), {
        ...current,
        workerPid: pid,
        workerStartToken: startToken,
        workerNonce: nonce,
        updatedAt: new Date().toISOString(),
      } satisfies OracleJob);
    }
    options.signal?.throwIfAborted();
    // The worker cannot claim the record until its launcher publishes the initial identity.
    await new Promise<void>((resolveStart, rejectStart) => {
      child.send("start", (error) => error ? rejectStart(error) : resolveStart());
    });
    started = true;
    return { pid, startToken, nonce };
  } catch (error) {
    if (!started) child.kill();
    throw error;
  } finally {
    if (child.connected) child.disconnect();
    child.unref();
  }
}

export async function isJobWorkerAlive(job: OracleJob): Promise<boolean> {
  return await trackedProcessState(job.workerPid, job.workerStartToken) !== "dead";
}

export async function reconcileDeadWorker(job: OracleJob, agentDir?: string): Promise<OracleJob> {
  if (isTerminalStatus(job.status)) return job;
  const jobDir = getJobDir(job.id, agentDir);

  if (await isJobWorkerAlive(job)) {
    return job;
  }

  // Re-read once in case the worker atomically wrote its terminal status right before exiting.
  const latest = readJobFromDir(jobDir);
  if (!latest) return job;
  if (isTerminalStatus(latest.status)) return latest;
  if (await isJobWorkerAlive(latest)) {
    return latest;
  }
  if (
    latest.status === "queued" && !latest.workerPid &&
    Date.now() - Date.parse(latest.createdAt) < LIVENESS_INTERVAL_MS &&
    !isJobCancelRequested(jobDir)
  ) return latest;

  // Also check if another live worker currently holds worker.lock.
  const lockPath = getWorkerLockPath(jobDir);
  if (existsSync(lockPath)) {
    try {
      const lock = JSON.parse(readFileSync(lockPath, "utf8")) as Partial<ProcessLockInfo>;
      if (await trackedProcessState(lock.pid, lock.startToken) !== "dead") return latest;
    } catch {
      // Stale/corrupt lock.
    }
  }

  // Identity queries yield to other writers. Don't overwrite a completion or a new owner.
  const current = readJobFromDir(jobDir);
  if (!current) return latest;
  if (
    isTerminalStatus(current.status) ||
    current.workerPid !== latest.workerPid ||
    current.workerStartToken !== latest.workerStartToken ||
    current.workerNonce !== latest.workerNonce
  ) return current;

  const cancelled = isJobCancelRequested(jobDir);
  const now = new Date().toISOString();
  const next: OracleJob = {
    ...current,
    status: cancelled ? "cancelled" : "failed",
    phase: cancelled ? "cancelled" : "failed",
    updatedAt: now,
    completedAt: now,
    error: cancelled
      ? "Cancelled by user."
      : current.workerPid
        ? "Worker process exited unexpectedly. Inspect logs/worker.log."
        : "Job never started a live worker process.",
  };
  await writeJsonAtomic(getJobJsonPath(jobDir), next);
  return next;
}

async function waitForWorkerExit(
  jobDir: string,
  pid: number,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const latest = readJobFromDir(jobDir);
    if (latest && isTerminalStatus(latest.status)) return true;
    if (!isProcessAlive(pid)) return true;
    await sleep(100);
  }
  return !isProcessAlive(pid);
}

export async function cancelJob(jobId: string, agentDir?: string): Promise<OracleJob> {
  const job = readJob(jobId, agentDir);
  if (!job) throw new Error(`Oracle job not found: ${jobId}`);
  if (isTerminalStatus(job.status)) return job;

  const jobDir = getJobDir(job.id, agentDir);
  // Workers check the marker at startup and while running.
  await writeFile(getCancelMarkerPath(jobDir), `${new Date().toISOString()}\n`, { mode: 0o600 });

  if (job.workerPid && job.workerStartToken && await isTrackedProcessAlive(job.workerPid, job.workerStartToken)) {
    // On Windows SIGTERM terminates the worker immediately, bypassing cleanup.
    if (process.platform !== "win32") {
      try {
        process.kill(job.workerPid, "SIGTERM");
      } catch {
        // Process may have exited between check and signal.
      }
    }

    const exited = await waitForWorkerExit(jobDir, job.workerPid, TERM_ESCALATION_MS);
    if (!exited && await isTrackedProcessAlive(job.workerPid, job.workerStartToken) &&
      !isTerminalStatus(readJobFromDir(jobDir)?.status ?? job.status)) {
      try {
        process.kill(job.workerPid, "SIGKILL");
      } catch {
        // Ignore race.
      }
      await waitForWorkerExit(jobDir, job.workerPid, 2_000);
    }
  }

  const latest = readJobFromDir(jobDir) ?? job;
  if (isTerminalStatus(latest.status)) return latest;
  const state = await trackedProcessState(latest.workerPid, latest.workerStartToken);
  const current = readJobFromDir(jobDir) ?? latest;
  if (isTerminalStatus(current.status)) return current;
  if (state === "alive") {
    throw new Error(`Worker process ${latest.workerPid} for job ${job.id.slice(0, 8)} did not exit after cancellation.`);
  }
  if (state === "unknown") {
    throw new Error("Cancellation requested, but the worker's process identity could not be verified.");
  }

  await removeRetainedArchive(current);
  const now = new Date().toISOString();
  const next: OracleJob = {
    ...current,
    status: "cancelled",
    phase: "cancelled",
    updatedAt: now,
    completedAt: now,
    error: "Cancelled by user.",
  };
  await writeJsonAtomic(getJobJsonPath(jobDir), next);
  return next;
}

export async function removeRetainedArchive(job: OracleJob): Promise<void> {
  if (!job.archivePath || job.archiveDeletedAfterUpload) return;
  try {
    const info = await lstat(job.archivePath);
    if (info.isFile()) {
      await rm(job.archivePath, { force: true });
    }
  } catch {
    // Missing or inaccessible archive path; ignore during cleanup.
  }
}

export async function cleanJobDir(jobId: string, agentDir?: string): Promise<{ removed: boolean; reason?: string }> {
  const job = readJob(jobId, agentDir);
  if (!job) throw new Error(`Oracle job not found: ${jobId}`);
  const reconciled = await reconcileDeadWorker(job, agentDir);
  if (!isTerminalStatus(reconciled.status)) {
    return { removed: false, reason: `Job ${job.id.slice(0, 8)} is still ${reconciled.status}; cancel it first.` };
  }
  await removeRetainedArchive(reconciled);
  const jobDir = getJobDir(job.id, agentDir);
  await rm(jobDir, { recursive: true, force: true });
  return { removed: true };
}

export async function pruneExpiredJobs(config: OracleConfig, agentDir?: string): Promise<number> {
  const jobs = listJobs({ agentDir, includeAllProjects: true });
  const now = Date.now();
  let removed = 0;

  for (const job of jobs) {
    if (!isTerminalStatus(job.status)) continue;
    const jobDir = getJobDir(job.id, agentDir);

    const retentionMs =
      job.status === "failed" ? config.cleanup.failedJobRetentionMs : config.cleanup.completeJobRetentionMs;
    const referenceMs = Date.parse(job.completedAt ?? job.createdAt);
    if (!Number.isFinite(referenceMs)) continue;
    if (now - referenceMs >= retentionMs) {
      await removeRetainedArchive(job);
      await rm(jobDir, { recursive: true, force: true }).catch(() => undefined);
      removed += 1;
    }
  }

  return removed;
}

export interface JobWatcherOptions {
  agentDir?: string;
  sessionId?: string;
  cwd?: string;
  /** Fallback interval (ms) to reconcile SIGKILL'd workers while active jobs exist (default 15s). */
  livenessIntervalMs?: number;
  onJobTerminal: (job: OracleJob) => void | Promise<void>;
  onActiveCountChange?: (activeCount: number) => void;
  onError?: (error: unknown) => void;
}

/**
 * Watches only active jobs belonging to the current session using native `fs.promises.watch`.
 * Runs ZERO timers and ZERO subprocesses when idle; while jobs are active, keeps a single
 * low-frequency liveness sweep to catch SIGKILL/OOM exits that never write `job.json`.
 */
export class JobWatcher {
  private readonly watchers = new Map<string, AbortController>();
  private readonly delivering = new Set<string>();
  private readonly options: JobWatcherOptions;
  private livenessTimer: NodeJS.Timeout | undefined;
  private livenessRunning = false;
  private disposed = false;

  constructor(options: JobWatcherOptions) {
    this.options = options;
  }

  get activeCount(): number {
    return this.watchers.size;
  }

  get isWatching(): boolean {
    return this.watchers.size > 0;
  }

  track(jobId: string): void {
    if (this.disposed || this.watchers.has(jobId)) return;
    const controller = new AbortController();
    this.watchers.set(jobId, controller);
    this.notifyCount();
    this.ensureLivenessTimer();

    const jobDir = getJobDir(jobId, this.options.agentDir);
    void this.watchJobDir(jobId, jobDir, controller);
  }

  /** One-time scan at session start to pick up running jobs and deliver restart completions. */
  async syncSessionJobs(): Promise<void> {
    if (this.disposed || !this.options.sessionId) return;
    const jobs = listJobs({
      agentDir: this.options.agentDir,
      sessionId: this.options.sessionId,
      includeAllProjects: true,
    });

    for (const job of jobs) {
      const current = await reconcileDeadWorker(job, this.options.agentDir);
      if (isTerminalStatus(current.status)) {
        await this.deliverIfUnnotified(current);
      } else {
        this.track(current.id);
      }
    }
  }

  async checkJob(jobId: string): Promise<boolean> {
    if (this.disposed) return true;
    const jobDir = getJobDir(jobId, this.options.agentDir);
    const job = readJobFromDir(jobDir);
    if (!job) {
      // A transient read/parse failure is not confirmation that the job disappeared.
      try {
        await lstat(getJobJsonPath(jobDir));
        return false;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      this.untrack(jobId);
      return true;
    }
    const current = await reconcileDeadWorker(job, this.options.agentDir);
    if (this.disposed) return true;
    if (!isTerminalStatus(current.status)) return false;

    if (!await this.deliverIfUnnotified(current)) return false;
    this.untrack(jobId);
    return true;
  }

  private async watchJobDir(jobId: string, jobDir: string, controller: AbortController): Promise<void> {
    const listener = new AbortController();
    try {
      const signal = AbortSignal.any([controller.signal, listener.signal]);
      const watcher = watch(jobDir, { signal, persistent: false });
      // The iterator is lazy: next() attaches the watcher and buffers the first event
      // while the initial state check is in flight.
      const first = watcher.next();
      void first.catch(() => undefined); // It may reject before the initial check completes.
      if (await this.checkJob(jobId)) return;

      for (let result = await first; !result.done; result = await watcher.next()) {
        if (signal.aborted) break;
        const event = result.value;
        if (event.filename && event.filename !== "job.json") continue;
        if (await this.checkJob(jobId)) break;
      }
    } catch (error) {
      if (!controller.signal.aborted && (error as NodeJS.ErrnoException)?.name !== "AbortError") {
        this.options.onError?.(error);
      }
    } finally {
      // If native watching failed, leave the job tracked for the liveness sweep.
      listener.abort();
    }
  }

  private async deliverIfUnnotified(job: OracleJob): Promise<boolean> {
    if (this.delivering.has(job.id)) return false;
    const jobDir = getJobDir(job.id, this.options.agentDir);
    if (isJobNotified(jobDir)) return true;
    this.delivering.add(job.id);
    try {
      if (!await claimJobNotification(jobDir)) return true;
      try {
        await this.options.onJobTerminal(job);
        return true;
      } catch (error) {
        await releaseJobNotificationClaim(jobDir);
        this.options.onError?.(error);
        return false;
      }
    } finally {
      this.delivering.delete(job.id);
    }
  }

  private untrack(jobId: string): void {
    const controller = this.watchers.get(jobId);
    if (!controller) return;
    this.watchers.delete(jobId);
    controller.abort();
    this.notifyCount();
    if (this.watchers.size === 0) this.stopLivenessTimer();
  }

  private ensureLivenessTimer(): void {
    if (this.livenessTimer || this.disposed) return;
    const intervalMs = this.options.livenessIntervalMs ?? LIVENESS_INTERVAL_MS;
    this.livenessTimer = setInterval(() => {
      void this.runLivenessSweep();
    }, intervalMs);
    this.livenessTimer.unref();
  }

  private stopLivenessTimer(): void {
    if (!this.livenessTimer) return;
    clearInterval(this.livenessTimer);
    this.livenessTimer = undefined;
  }

  private async runLivenessSweep(): Promise<void> {
    if (this.livenessRunning || this.disposed || this.watchers.size === 0) return;
    this.livenessRunning = true;
    try {
      for (const jobId of Array.from(this.watchers.keys())) {
        if (this.disposed) break;
        try {
          await this.checkJob(jobId);
        } catch (error) {
          this.options.onError?.(error);
        }
      }
    } finally {
      this.livenessRunning = false;
    }
  }

  private notifyCount(): void {
    try {
      this.options.onActiveCountChange?.(this.watchers.size);
    } catch (error) {
      this.options.onError?.(error);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.stopLivenessTimer();
    for (const controller of this.watchers.values()) {
      controller.abort();
    }
    this.watchers.clear();
  }
}

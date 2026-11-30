import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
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

export const TERMINAL_JOB_STATUSES = new Set<OracleJobStatus>(["complete", "failed", "cancelled"]);
const POST_NOTIFY_RETENTION_GRACE_MS = 60_000;
const DEAD_WORKER_GRACE_MS = 3_000;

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

export function getNotifiedMarkerPath(jobDir: string): string {
  return join(jobDir, "notified");
}

export async function writeJsonAtomic(filePath: string, value: unknown): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  await writeFile(tempPath, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await rename(tempPath, filePath);
}

export function readJobFromDir(jobDir: string): OracleJob | undefined {
  const jsonPath = getJobJsonPath(jobDir);
  if (!existsSync(jsonPath)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(jsonPath, "utf8")) as Partial<OracleJob>;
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

export function isProcessAlive(pid: number | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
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

export function resolveJobByIdOrPrefix(idOrPrefix: string, options: ListJobsOptions = {}): OracleJob | undefined {
  const needle = idOrPrefix.trim();
  if (!needle) return undefined;

  const exact = readJob(needle, options.agentDir);
  if (exact) {
    if (!options.includeAllProjects && options.cwd && resolve(exact.cwd) !== resolve(options.cwd)) {
      return undefined;
    }
    return exact;
  }

  const matches = listJobs(options).filter((job) => job.id.startsWith(needle));
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    throw new Error(
      `Ambiguous job prefix "${needle}" matches ${matches.length} jobs: ${matches.slice(0, 5).map((j) => j.id.slice(0, 8)).join(", ")}`,
    );
  }
  return undefined;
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
    conversationId: input.conversationId,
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

export function spawnDetachedWorker(
  workerScriptPath: string,
  jobDir: string,
  options: { agentDir?: string; env?: NodeJS.ProcessEnv } = {},
): number {
  const child = spawn(process.execPath, [workerScriptPath, jobDir], {
    detached: true,
    stdio: "ignore",
    env: {
      ...process.env,
      ...(options.agentDir ? { PI_CODING_AGENT_DIR: options.agentDir } : {}),
      ...options.env,
    },
  });
  child.unref();
  if (!child.pid) {
    throw new Error(`Failed to spawn detached Oracle worker for ${jobDir}`);
  }
  return child.pid;
}

export async function reconcileDeadWorker(job: OracleJob, agentDir?: string): Promise<OracleJob> {
  if (isTerminalStatus(job.status)) return job;
  const jobDir = getJobDir(job.id, agentDir);
  if (!job.workerPid) return job;
  if (isProcessAlive(job.workerPid)) return job;

  const updatedAgeMs = Date.now() - Date.parse(job.updatedAt);
  if (Number.isFinite(updatedAgeMs) && updatedAgeMs < DEAD_WORKER_GRACE_MS) {
    return job;
  }

  // Re-read once in case the worker finished writing its terminal state right before exiting.
  const latest = readJobFromDir(jobDir);
  if (latest && isTerminalStatus(latest.status)) return latest;

  const cancelled = isJobCancelRequested(jobDir);
  const now = new Date().toISOString();
  const next: OracleJob = {
    ...(latest ?? job),
    status: cancelled ? "cancelled" : "failed",
    phase: cancelled ? "cancelled" : "failed",
    updatedAt: now,
    completedAt: now,
    error: cancelled ? "Cancelled by user." : "Worker process exited unexpectedly. Inspect logs/worker.log.",
  };
  await writeJsonAtomic(getJobJsonPath(jobDir), next);
  return next;
}

export async function cancelJob(jobId: string, agentDir?: string): Promise<OracleJob> {
  const job = readJob(jobId, agentDir);
  if (!job) throw new Error(`Oracle job not found: ${jobId}`);
  if (isTerminalStatus(job.status)) return job;

  const jobDir = getJobDir(job.id, agentDir);
  await writeFile(getCancelMarkerPath(jobDir), `${new Date().toISOString()}\n`, { mode: 0o600 });

  if (job.workerPid && isProcessAlive(job.workerPid)) {
    try {
      process.kill(job.workerPid, "SIGTERM");
    } catch {
      // Process may have just exited.
    }
    return { ...job, status: "cancelled", phase: "cancelled" };
  }

  const now = new Date().toISOString();
  const next: OracleJob = {
    ...job,
    status: "cancelled",
    phase: "cancelled",
    updatedAt: now,
    completedAt: now,
    error: "Cancelled by user.",
  };
  await writeJsonAtomic(getJobJsonPath(jobDir), next);
  return next;
}

export async function cleanJobDir(jobId: string, agentDir?: string): Promise<{ removed: boolean; reason?: string }> {
  const job = readJob(jobId, agentDir);
  if (!job) throw new Error(`Oracle job not found: ${jobId}`);
  const reconciled = await reconcileDeadWorker(job, agentDir);
  if (!isTerminalStatus(reconciled.status)) {
    return { removed: false, reason: `Job ${job.id.slice(0, 8)} is still ${reconciled.status}; cancel it first.` };
  }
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

    const notifiedPath = getNotifiedMarkerPath(jobDir);
    if (existsSync(notifiedPath)) {
      try {
        const ageSinceNotify = now - statSync(notifiedPath).mtimeMs;
        if (ageSinceNotify < POST_NOTIFY_RETENTION_GRACE_MS) continue;
      } catch {
        // Ignore stat race.
      }
    }

    const retentionMs =
      job.status === "failed" ? config.cleanup.failedJobRetentionMs : config.cleanup.completeJobRetentionMs;
    const referenceMs = Date.parse(job.completedAt ?? job.createdAt);
    if (!Number.isFinite(referenceMs)) continue;
    if (now - referenceMs >= retentionMs) {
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
  intervalMs?: number;
  onJobTerminal: (job: OracleJob) => void | Promise<void>;
  onActiveCountChange?: (activeCount: number) => void;
}

/**
 * Watches only active jobs belonging to the current session.
 * Runs ZERO timers and ZERO subprocesses when idle.
 */
export class JobWatcher {
  private readonly trackedIds = new Set<string>();
  private readonly options: JobWatcherOptions;
  private timer: NodeJS.Timeout | undefined;
  private checking = false;

  constructor(options: JobWatcherOptions) {
    this.options = options;
  }

  get activeCount(): number {
    return this.trackedIds.size;
  }

  get isTimerRunning(): boolean {
    return this.timer !== undefined;
  }

  track(jobId: string): void {
    this.trackedIds.add(jobId);
    this.options.onActiveCountChange?.(this.trackedIds.size);
    this.ensureTimer();
  }

  /** One-time scan at session start to pick up running jobs and deliver restart completions. */
  async syncSessionJobs(): Promise<void> {
    if (!this.options.sessionId) return;
    const jobs = listJobs({
      agentDir: this.options.agentDir,
      sessionId: this.options.sessionId,
      includeAllProjects: true,
    });

    for (const job of jobs) {
      const current = await reconcileDeadWorker(job, this.options.agentDir);
      const jobDir = getJobDir(current.id, this.options.agentDir);
      if (isTerminalStatus(current.status)) {
        if (!isJobNotified(jobDir)) {
          const claimed = await claimJobNotification(jobDir);
          if (claimed) await this.options.onJobTerminal(current);
        }
      } else {
        this.trackedIds.add(current.id);
      }
    }

    this.options.onActiveCountChange?.(this.trackedIds.size);
    if (this.trackedIds.size > 0) this.ensureTimer();
    else this.stopTimer();
  }

  async checkOnce(): Promise<void> {
    if (this.checking || this.trackedIds.size === 0) return;
    this.checking = true;
    try {
      for (const jobId of Array.from(this.trackedIds)) {
        const job = readJob(jobId, this.options.agentDir);
        if (!job) {
          this.trackedIds.delete(jobId);
          continue;
        }
        const current = await reconcileDeadWorker(job, this.options.agentDir);
        if (isTerminalStatus(current.status)) {
          this.trackedIds.delete(jobId);
          const jobDir = getJobDir(current.id, this.options.agentDir);
          const claimed = await claimJobNotification(jobDir);
          if (claimed) {
            await this.options.onJobTerminal(current);
          }
        }
      }
    } finally {
      this.checking = false;
      this.options.onActiveCountChange?.(this.trackedIds.size);
      if (this.trackedIds.size === 0) this.stopTimer();
    }
  }

  private ensureTimer(): void {
    if (this.timer) return;
    const intervalMs = this.options.intervalMs ?? 3_000;
    this.timer = setInterval(() => {
      void this.checkOnce();
    }, intervalMs);
    this.timer.unref();
  }

  private stopTimer(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  dispose(): void {
    this.stopTimer();
    this.trackedIds.clear();
  }
}

import childProcess from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { lstat, rename, rm, watch, type FileChangeInfo } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { scrubBrowserSubprocessEnv } from "./browser.ts";
import { getOracleJobsDir, isRecord, type OracleConfig } from "./config.ts";
import {
  getJobDir,
  getJobJsonPath,
  listJobs,
  readJob,
  readJobFromDir,
  readJobRecord,
  writeJsonAtomic,
  writeTextAtomic,
  type OracleJob,
  type OracleJobStatus,
} from "./job-store.ts";
import { syncDirectory } from "./persistence.ts";
import {
  hasErrorCode,
  isLockHeld,
  lockStatus,
  releaseExclusiveProcessLock,
  stopTrackedWorker,
  trackedProcessState,
  tryAcquireExclusiveProcessLock,
  waitForExclusiveProcessLock,
  workerStartToken,
} from "./process.ts";

export * from "./job-store.ts";
export {
  acquireExclusiveProcessLock,
  getProcessIdentity,
  isTrackedProcessAlive,
  releaseExclusiveProcessLock,
  tryAcquireExclusiveProcessLock,
  type AcquireProcessLockResult,
  type ProcessLockInfo,
} from "./process.ts";

const TERMINAL_JOB_STATUSES = new Set<OracleJobStatus>(["complete", "failed", "cancelled"]);
const LIVENESS_INTERVAL_MS = 15_000;
const DARWIN_WATCH_ARM_RECHECK_MS = 200;

export function isTerminalStatus(status: OracleJobStatus): boolean {
  return TERMINAL_JOB_STATUSES.has(status);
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

export function getAdmissionLockPath(): string {
  return join(getOracleJobsDir(), "admission.lock");
}

export function isJobNotified(jobDir: string): boolean {
  return existsSync(getNotifiedMarkerPath(jobDir));
}

export function isJobCancelRequested(jobDir: string): boolean {
  return existsSync(getCancelMarkerPath(jobDir));
}

/** Publish a complete, durable marker without overwriting a competing claim. */
export async function claimJobNotification(jobDir: string): Promise<boolean> {
  try {
    await writeTextAtomic(getNotifiedMarkerPath(jobDir), `${new Date().toISOString()}\n`, {
      noClobber: true,
    });
    return true;
  } catch (error) {
    if (hasErrorCode(error, "EEXIST") || hasErrorCode(error, "ENOENT")) {
      return false;
    }
    throw error;
  }
}

async function releaseJobNotificationClaim(jobDir: string): Promise<void> {
  try {
    await rm(getNotifiedMarkerPath(jobDir), { force: true });
    await syncDirectory(jobDir);
  } catch (error) {
    if (!hasErrorCode(error, "ENOENT")) {
      throw new Error(`Could not release the Oracle notification claim in ${jobDir}.`, {
        cause: error,
      });
    }
  }
}

interface SpawnOptions {
  agentDir?: string | undefined;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal | undefined;
  identityRetryMs?: number;
}

export class WorkerLaunchCancelledError extends Error {
  constructor() {
    super("Oracle worker launch cancelled.");
  }
}

export class WorkerLaunchConflictError extends Error {}

function workerEnvironment(options: SpawnOptions, nonce: string): NodeJS.ProcessEnv {
  return scrubBrowserSubprocessEnv({
    ...process.env,
    ...(options.agentDir !== undefined && options.agentDir !== ""
      ? { PI_CODING_AGENT_DIR: options.agentDir }
      : {}),
    ...options.env,
    PI_ORACLE_WORKER_NONCE: nonce,
  });
}

function pendingLaunchPath(jobDir: string): string {
  return join(jobDir, "job.json.launch");
}

function launchLockPath(jobDir: string): string {
  return join(jobDir, "launch.lock");
}

function unreadableLaunchLock(path: string): WorkerLaunchConflictError {
  return new WorkerLaunchConflictError(`Oracle launch lock ${path} is unreadable or malformed.`);
}

// A paused launcher can outlive the grace interval. Serialize publication with
// stale-job reconciliation, independently of the worker's own lifetime lock.
async function withLaunchLock<T>(
  jobDir: string,
  run: () => Promise<T>,
  onHeld?: () => T,
): Promise<T> {
  const path = launchLockPath(jobDir);
  const result = await tryAcquireExclusiveProcessLock(path);
  if (result.status === "unreadable") {
    throw unreadableLaunchLock(result.path);
  }
  if (result.status === "held") {
    if (onHeld) {
      return onHeld();
    }
    throw new WorkerLaunchConflictError(`Oracle launch lock ${path} is held.`);
  }
  try {
    return await run();
  } finally {
    await releaseExclusiveProcessLock(path, result.lock.nonce);
  }
}

function readPendingLaunch(jobDir: string): OracleJob {
  const job = readJobFromDir(jobDir);
  if (isJobCancelRequested(jobDir)) {
    throw new WorkerLaunchCancelledError();
  }
  if (!job || !isUnlaunched(job)) {
    throw new WorkerLaunchConflictError(`Oracle job changed before worker launch: ${jobDir}`);
  }
  return job;
}

async function publishWorkerIdentity(
  jobDir: string,
  identity: { pid: number; startToken: string; nonce: string },
): Promise<void> {
  const current = readPendingLaunch(jobDir);
  const pending = pendingLaunchPath(jobDir);
  await writeJsonAtomic(
    pending,
    {
      ...current,
      workerPid: identity.pid,
      workerStartToken: identity.startToken,
      workerNonce: identity.nonce,
      updatedAt: new Date().toISOString(),
    } satisfies OracleJob,
    { noClobber: true },
  );
  try {
    // Cancel publishes its marker before removing the staged record. After this
    // check, the rename either wins (so cancel sees the PID) or loses to that removal.
    readPendingLaunch(jobDir);
    await rename(pending, getJobJsonPath(jobDir));
  } catch (error) {
    await rm(pending, { force: true });
    throw error;
  }
  await syncDirectory(jobDir);
}

/**
 * Spawns a detached worker process and records its verified `(pid, startToken, nonce)`
 * into `job.json` before handing it off, unless cancellation wins and the child exits without starting.
 */
export async function spawnDetachedWorker(
  workerScriptPath: string,
  jobDir: string,
  options: SpawnOptions = {},
): Promise<{ pid: number; startToken: string; nonce: string }> {
  options.signal?.throwIfAborted();
  const nonce = randomUUID();
  const child = childProcess.spawn(
    process.execPath,
    [workerScriptPath, jobDir, "--wait-for-launch"],
    {
      detached: true,
      windowsHide: true,
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      env: workerEnvironment(options, nonce),
    },
  );
  const { promise: closed, resolve: markClosed } = Promise.withResolvers<undefined>();
  const onClose = () => markClosed(undefined);
  let childError: Error | undefined;
  const onError = (error: Error) => {
    childError = error;
  };
  child.once("close", onClose);
  child.on("error", onError);
  try {
    await once(child, "spawn", { signal: options.signal });
    const pid = child.pid;
    if (pid === undefined || pid === 0) {
      throw new Error(`Failed to spawn detached Oracle worker for ${jobDir}`);
    }

    const startToken = await workerStartToken(pid, options.signal, options.identityRetryMs);
    await withLaunchLock(jobDir, () => publishWorkerIdentity(jobDir, { pid, startToken, nonce }));
    if (isJobCancelRequested(jobDir)) {
      throw new WorkerLaunchCancelledError();
    }
    options.signal?.throwIfAborted();
    // The worker cannot claim the record until its launcher publishes the initial identity.
    await new Promise<void>((resolveStart, rejectStart) => {
      child.send("start", (error) => (error ? rejectStart(error) : resolveStart()));
    });
    if (childError) {
      throw childError;
    }
    return { pid, startToken, nonce };
  } catch (error) {
    // Cancel may stop the child between publication and IPC startup. Preserve the
    // cancelled record rather than sending dispatch down its failed-launch cleanup path.
    const cancelled = isJobCancelRequested(jobDir);
    // Join the child and its IPC channel before dispatch may delete the job directory.
    child.kill("SIGKILL");
    await closed;
    if (cancelled && !(error instanceof WorkerLaunchCancelledError)) {
      throw new WorkerLaunchCancelledError();
    }
    throw error;
  } finally {
    if (child.connected) {
      child.disconnect();
    }
    child.unref();
    child.off("close", onClose);
    child.off("error", onError);
  }
}

export async function isJobWorkerAlive(job: OracleJob, agentDir?: string): Promise<boolean> {
  if (!isUnlaunched(job)) {
    return (await trackedProcessState(job.workerPid, job.workerStartToken)) !== "dead";
  }
  const jobDir = getJobDir(job.id, agentDir);
  if (isJobCancelRequested(jobDir)) {
    return false;
  }
  if (Date.now() - Date.parse(job.createdAt) < LIVENESS_INTERVAL_MS) {
    return true;
  }
  const path = launchLockPath(jobDir);
  const status = await lockStatus(path);
  if (status === "unreadable") {
    throw unreadableLaunchLock(path);
  }
  return status === "held";
}

function isUnlaunched(job: OracleJob): boolean {
  return job.status === "queued" && (job.workerPid === undefined || job.workerPid === 0);
}

function hasSameWorkerIdentity(job: OracleJob, other: OracleJob): boolean {
  return (
    job.workerPid === other.workerPid &&
    job.workerStartToken === other.workerStartToken &&
    job.workerNonce === other.workerNonce
  );
}

function workerExitError(job: OracleJob): string {
  if (job.workerPid === undefined || job.workerPid === 0) {
    return "Job never started a live worker process.";
  }
  return "Worker process exited unexpectedly. Inspect logs/worker.log.";
}

export async function reconcileDeadWorker(job: OracleJob, agentDir?: string): Promise<OracleJob> {
  if (isTerminalStatus(job.status)) {
    return job;
  }
  const jobDir = getJobDir(job.id, agentDir);

  if (await isJobWorkerAlive(job, agentDir)) {
    return job;
  }

  // Re-read once in case the worker atomically wrote its terminal status right before exiting.
  const latest = readJobFromDir(jobDir);
  if (!latest) {
    return job;
  }
  if (isTerminalStatus(latest.status) || (await isJobWorkerAlive(latest, agentDir))) {
    return latest;
  }

  // Also check if another live worker currently holds worker.lock.
  const lockPath = getWorkerLockPath(jobDir);
  if (await isLockHeld(lockPath)) {
    return latest;
  }
  if (!isUnlaunched(latest) || isJobCancelRequested(jobDir)) {
    return recordWorkerExit(latest, jobDir);
  }
  return withLaunchLock(
    jobDir,
    () => recordWorkerExit(latest, jobDir),
    () => readJobFromDir(jobDir) ?? latest,
  );
}

async function recordWorkerExit(latest: OracleJob, jobDir: string): Promise<OracleJob> {
  // Identity queries yield to other writers. Don't overwrite a completion or a new owner.
  if (isJobCancelRequested(jobDir)) {
    await rm(pendingLaunchPath(jobDir), { force: true });
  }
  const current = readJobFromDir(jobDir);
  if (!current) {
    return latest;
  }
  if (isTerminalStatus(current.status) || !hasSameWorkerIdentity(current, latest)) {
    return current;
  }

  return finishWorkerExit(jobDir, current);
}

export async function cancelJob(
  jobId: string,
  agentDir?: string,
  options: { pollMs?: number } = {},
): Promise<OracleJob> {
  const job = readJob(jobId, agentDir);
  if (!job) {
    throw new Error(`Oracle job not found: ${jobId}`);
  }
  if (isTerminalStatus(job.status)) {
    return job;
  }

  const jobDir = getJobDir(job.id, agentDir);
  const pollMs = options.pollMs ?? 50;
  // Workers check the marker at startup and while running.
  await writeTextAtomic(getCancelMarkerPath(jobDir), `${new Date().toISOString()}\n`);
  await rm(pendingLaunchPath(jobDir), { force: true });
  const launched = readJobFromDir(jobDir) ?? job;

  if (
    !isTerminalStatus(launched.status) &&
    launched.workerPid !== undefined &&
    typeof launched.workerStartToken === "string" &&
    launched.workerStartToken !== ""
  ) {
    await stopTrackedWorker(launched.workerPid, launched.workerStartToken, pollMs, () =>
      isTerminalStatus(readJobFromDir(jobDir)?.status ?? launched.status),
    );
  }

  return finishCancellation(jobDir, launched);
}

async function finishCancellation(jobDir: string, job: OracleJob): Promise<OracleJob> {
  const latest = readJobFromDir(jobDir) ?? job;
  if (isTerminalStatus(latest.status)) {
    return latest;
  }
  const state = await trackedProcessState(latest.workerPid, latest.workerStartToken);
  const current = readJobFromDir(jobDir) ?? latest;
  if (isTerminalStatus(current.status)) {
    return current;
  }
  if (!hasSameWorkerIdentity(current, latest)) {
    return finishCancellation(jobDir, current);
  }
  if (state === "alive") {
    throw new Error(
      `Worker process ${String(latest.workerPid)} for job ${job.id.slice(0, 8)} did not exit after cancellation.`,
    );
  }
  if (state === "unknown") {
    throw new Error(
      "Cancellation requested, but the worker's process identity could not be verified.",
    );
  }

  const result = await finishWorkerExit(jobDir, current);
  return !isTerminalStatus(result.status) && !hasSameWorkerIdentity(result, current)
    ? finishCancellation(jobDir, result)
    : result;
}

async function finishWorkerExit(jobDir: string, job: OracleJob): Promise<OracleJob> {
  let archiveWarning = "";
  try {
    await removeRetainedArchive(job);
  } catch (error) {
    archiveWarning = ` ${error instanceof Error ? error.message : String(error)}`;
  }

  // Cleanup can stall. Only serialize publication, without waiting for a launcher.
  const lockPath = join(jobDir, "terminal.lock");
  const lock = await waitForExclusiveProcessLock(lockPath, "terminal");
  try {
    const current = readJobFromDir(jobDir);
    if (!current) {
      return job;
    }
    if (isTerminalStatus(current.status) || !hasSameWorkerIdentity(current, job)) {
      return current;
    }
    const cancelled = isJobCancelRequested(jobDir);
    const status = cancelled ? "cancelled" : "failed";
    const message = cancelled ? "Cancelled by user." : workerExitError(current);
    const now = new Date().toISOString();
    const next: OracleJob = {
      ...current,
      status,
      phase: status,
      updatedAt: now,
      completedAt: now,
      error: message + archiveWarning,
    };
    await writeJsonAtomic(getJobJsonPath(jobDir), next);
    return next;
  } finally {
    await releaseExclusiveProcessLock(lockPath, lock.nonce);
  }
}

export async function removeRetainedArchive(job: OracleJob): Promise<void> {
  if (
    typeof job.archivePath !== "string" ||
    job.archivePath === "" ||
    job.archiveDeletedAfterUpload === true
  ) {
    return;
  }
  try {
    const info = await lstat(job.archivePath);
    if (info.isFile()) {
      await rm(job.archivePath, { force: true });
    }
  } catch (error) {
    if (!hasErrorCode(error, "ENOENT")) {
      throw new Error(`Could not remove retained Oracle archive ${job.archivePath}.`, {
        cause: error,
      });
    }
  }
}

async function removeTerminalJobDir(jobDir: string): Promise<void> {
  // A concurrent notification claim can add a marker after rm enumerates the directory.
  await rm(jobDir, { recursive: true, force: true, maxRetries: 3 });
}

export async function cleanJobDir(
  jobId: string,
  agentDir?: string,
): Promise<{ removed: boolean; reason?: string }> {
  const job = readJob(jobId, agentDir);
  if (!job) {
    throw new Error(`Oracle job not found: ${jobId}`);
  }
  const reconciled = await reconcileDeadWorker(job, agentDir);
  if (!isTerminalStatus(reconciled.status)) {
    return {
      removed: false,
      reason: `Job ${job.id.slice(0, 8)} is still ${reconciled.status}; cancel it first.`,
    };
  }
  await removeRetainedArchive(reconciled);
  const jobDir = getJobDir(job.id, agentDir);
  await removeTerminalJobDir(jobDir);
  return { removed: true };
}

export async function pruneExpiredJobs(
  config: OracleConfig,
  agentDir?: string,
  scannedJobs?: readonly OracleJob[],
): Promise<number> {
  const jobs = scannedJobs ?? listJobs({ agentDir, includeAllProjects: true });
  const now = Date.now();
  let removed = 0;

  for (const job of jobs) {
    if (!isTerminalStatus(job.status)) {
      continue;
    }
    const jobDir = getJobDir(job.id, agentDir);

    const retentionMs =
      job.status === "failed"
        ? config.cleanup.failedJobRetentionMs
        : config.cleanup.completeJobRetentionMs;
    const referenceMs = Date.parse(job.completedAt ?? job.createdAt);
    if (!Number.isFinite(referenceMs)) {
      continue;
    }
    if (now - referenceMs >= retentionMs) {
      try {
        await removeRetainedArchive(job);
        await removeTerminalJobDir(jobDir);
        removed += 1;
      } catch (error) {
        console.error(`Could not prune Oracle job ${job.id}:`, error);
      }
    }
  }

  return removed;
}

async function recheckJobRecord(
  jobDir: string,
  intervalMs: number,
): Promise<ReturnType<typeof readJobRecord> | { state: "updating" }> {
  // A transient access failure should keep the fallback sweep armed.
  let modifiedAt: number;
  try {
    modifiedAt = (await lstat(getJobJsonPath(jobDir))).mtimeMs;
  } catch (error) {
    return hasErrorCode(error, "ENOENT") ? { state: "missing" } : { state: "unreadable", error };
  }
  // A rename may have replaced the record since the first read. Allow a recently
  // changed record one liveness interval to settle, and never drop a live owner.
  const current = readJobRecord(jobDir);
  if (current.state === "missing") {
    return { state: "updating" };
  }
  if (current.state !== "invalid") {
    return current;
  }
  if (Date.now() - modifiedAt < intervalMs || (await isLockHeld(getWorkerLockPath(jobDir)))) {
    return { state: "updating" };
  }
  return readJobRecord(jobDir);
}

interface JobWatcherOptions {
  agentDir?: string | undefined;
  sessionId?: string | undefined;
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
  private readonly inFlight = new Set<Promise<unknown>>();
  private readonly options: JobWatcherOptions;
  private readonly livenessIntervalMs: number;
  private livenessTimer: NodeJS.Timeout | undefined;
  private livenessRunning = false;
  private disposed = false;

  constructor(options: JobWatcherOptions) {
    this.options = options;
    this.livenessIntervalMs = options.livenessIntervalMs ?? LIVENESS_INTERVAL_MS;
  }

  private isDisposed(): boolean {
    return this.disposed;
  }

  private own<T>(work: Promise<T>): Promise<T> {
    const task = work.finally(() => {
      this.inFlight.delete(task);
    });
    this.inFlight.add(task);
    return task;
  }

  private reportError(error: unknown): void {
    if (this.isDisposed()) {
      return;
    }
    try {
      this.options.onError?.(error);
    } catch (callbackError) {
      console.error("Oracle watcher error callback failed:", callbackError);
    }
  }

  get activeCount(): number {
    return this.watchers.size;
  }

  get isWatching(): boolean {
    return this.watchers.size > 0;
  }

  track(jobId: string): void {
    if (this.isDisposed() || this.watchers.has(jobId)) {
      return;
    }
    const jobDir = getJobDir(jobId, this.options.agentDir);
    const controller = new AbortController();
    this.watchers.set(jobId, controller);
    this.own(this.watchJobDir(jobId, jobDir, controller)).catch((error: unknown) => {
      if (!controller.signal.aborted && !(isRecord(error) && error["name"] === "AbortError")) {
        this.reportError(error);
      }
    });
    this.notifyCount();
    this.ensureLivenessTimer();
  }

  /** One-time scan at session start to pick up running jobs and deliver restart completions. */
  syncSessionJobs(scannedJobs?: readonly OracleJob[]): Promise<void> {
    return this.own(this.scanSessionJobs(scannedJobs));
  }

  private async scanSessionJobs(scannedJobs?: readonly OracleJob[]): Promise<void> {
    if (
      this.isDisposed() ||
      this.options.sessionId === undefined ||
      this.options.sessionId === ""
    ) {
      return;
    }
    const jobs =
      scannedJobs ??
      listJobs({
        agentDir: this.options.agentDir,
        sessionId: this.options.sessionId,
        includeAllProjects: true,
      });

    for (const job of jobs) {
      if (this.isDisposed()) {
        break;
      }
      if (scannedJobs !== undefined && job.sessionId !== this.options.sessionId) {
        continue;
      }
      const current = await reconcileDeadWorker(job, this.options.agentDir);
      if (isTerminalStatus(current.status)) {
        await this.deliverIfUnnotified(current);
      } else {
        this.track(current.id);
      }
    }
  }

  checkJob(jobId: string): Promise<boolean> {
    return this.own(this.checkTrackedJob(jobId));
  }

  private async checkTrackedJob(jobId: string): Promise<boolean> {
    if (this.isDisposed()) {
      return true;
    }
    const jobDir = getJobDir(jobId, this.options.agentDir);
    const initial = readJobRecord(jobDir);
    const record =
      initial.state === "invalid" || initial.state === "missing"
        ? await recheckJobRecord(jobDir, this.livenessIntervalMs)
        : initial;
    if (this.isDisposed()) {
      return true;
    }
    switch (record.state) {
      case "updating":
        return false;
      case "unreadable":
        this.reportError(record.error);
        return false;
      case "missing":
        this.untrack(jobId);
        return true;
      case "invalid":
        if (this.untrack(jobId) && !this.isDisposed()) {
          this.reportError(
            new Error(`Invalid Oracle job record ${getJobJsonPath(jobDir)}: ${record.reason}.`),
          );
        }
        return true;
      case "ok":
        return this.checkCompletion(jobId, record.job);
    }
  }

  private async checkCompletion(jobId: string, job: OracleJob): Promise<boolean> {
    const current = await reconcileDeadWorker(job, this.options.agentDir);
    if (this.isDisposed()) {
      return true;
    }
    if (!isTerminalStatus(current.status)) {
      return false;
    }

    if (!(await this.deliverIfUnnotified(current))) {
      return false;
    }
    this.untrack(jobId);
    return true;
  }

  private async waitForFirstWatchEvent(
    jobId: string,
    watcher: AsyncIterator<FileChangeInfo<string>>,
    first: Promise<IteratorResult<FileChangeInfo<string>>>,
    signal: AbortSignal,
  ): Promise<IteratorResult<FileChangeInfo<string>> | undefined> {
    if (process.platform !== "darwin") {
      return first;
    }
    // libuv starts macOS FSEvents streams asynchronously on a CFRunLoop thread;
    // a write during stream startup can be dropped before FSEventStreamStart completes.
    const armCheck = new AbortController();
    const armSignal = AbortSignal.any([signal, armCheck.signal]);
    let settled:
      | { kind: "event"; next: IteratorResult<FileChangeInfo<string>> }
      | { kind: "recheck" };
    try {
      settled = await Promise.race([
        first.then((next) => ({ kind: "event" as const, next })),
        sleep(
          DARWIN_WATCH_ARM_RECHECK_MS,
          { kind: "recheck" as const },
          { signal: armSignal, ref: false },
        ),
      ]);
    } finally {
      armCheck.abort();
    }
    if (settled.kind === "event") {
      if (settled.next.done === true || signal.aborted) {
        return settled.next;
      }
      // Treat the first Darwin event as a post-arm wakeup regardless of filename
      // (for example, worker.lock cleanup after a dropped job.json rename).
      if (await this.checkJob(jobId)) {
        return undefined;
      }
      return watcher.next();
    }
    if (await this.checkJob(jobId)) {
      return undefined;
    }
    return first;
  }

  private async watchJobDir(
    jobId: string,
    jobDir: string,
    controller: AbortController,
  ): Promise<void> {
    const listener = new AbortController();
    let watcher: AsyncIterator<FileChangeInfo<string>> | undefined;
    let firstSettled: Promise<unknown> | undefined;
    try {
      const signal = AbortSignal.any([controller.signal, listener.signal]);
      watcher = watch(jobDir, { signal, persistent: false });
      // The iterator is lazy: next() attaches the watcher and buffers the first event
      // while the initial state check is in flight.
      const first = watcher.next();
      firstSettled = Promise.allSettled([first]); // Handle early rejection and join on exit.
      if (await this.checkJob(jobId)) {
        return;
      }

      const initial = await this.waitForFirstWatchEvent(jobId, watcher, first, signal);
      if (initial === undefined) {
        return;
      }
      for (let result = initial; result.done !== true; result = await watcher.next()) {
        if (signal.aborted) {
          break;
        }
        const event = result.value;
        if (
          typeof event.filename === "string" &&
          event.filename !== "" &&
          event.filename !== "job.json"
        ) {
          continue;
        }
        if (await this.checkJob(jobId)) {
          break;
        }
      }
    } finally {
      // If native watching failed, leave the job tracked for the liveness sweep.
      listener.abort();
      await firstSettled;
      try {
        await watcher?.return?.();
      } catch (error) {
        this.reportError(error);
      }
    }
  }

  private async deliverIfUnnotified(job: OracleJob): Promise<boolean> {
    if (this.isDisposed() || this.delivering.has(job.id)) {
      return false;
    }
    const jobDir = getJobDir(job.id, this.options.agentDir);
    if (isJobNotified(jobDir)) {
      return true;
    }
    this.delivering.add(job.id);
    try {
      if (!(await claimJobNotification(jobDir))) {
        return true;
      }
      if (this.isDisposed()) {
        await releaseJobNotificationClaim(jobDir);
        return false;
      }
      try {
        await this.options.onJobTerminal(job);
        return true;
      } catch (error) {
        this.reportError(error);
        await releaseJobNotificationClaim(jobDir);
        return false;
      }
    } finally {
      this.delivering.delete(job.id);
    }
  }

  private untrack(jobId: string): boolean {
    const controller = this.watchers.get(jobId);
    if (!controller) {
      return false;
    }
    this.watchers.delete(jobId);
    controller.abort();
    this.notifyCount();
    if (this.watchers.size === 0) {
      this.stopLivenessTimer();
    }
    return true;
  }

  private ensureLivenessTimer(): void {
    if (this.livenessTimer || this.isDisposed()) {
      return;
    }
    this.livenessTimer = setInterval(() => {
      this.own(this.runLivenessSweep()).catch((error: unknown) => this.reportError(error));
    }, this.livenessIntervalMs);
    this.livenessTimer.unref();
  }

  private stopLivenessTimer(): void {
    if (!this.livenessTimer) {
      return;
    }
    clearInterval(this.livenessTimer);
    this.livenessTimer = undefined;
  }

  private async runLivenessSweep(): Promise<void> {
    if (this.livenessRunning || this.isDisposed() || this.watchers.size === 0) {
      return;
    }
    this.livenessRunning = true;
    try {
      for (const jobId of Array.from(this.watchers.keys())) {
        if (this.isDisposed()) {
          break;
        }
        try {
          await this.checkJob(jobId);
        } catch (error) {
          this.reportError(error);
        }
      }
    } finally {
      this.livenessRunning = false;
    }
  }

  private notifyCount(): void {
    if (this.isDisposed()) {
      return;
    }
    try {
      this.options.onActiveCountChange?.(this.watchers.size);
    } catch (error) {
      this.reportError(error);
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.stopLivenessTimer();
    for (const controller of this.watchers.values()) {
      controller.abort();
    }
    this.watchers.clear();
    await Promise.allSettled(this.inFlight);
  }
}

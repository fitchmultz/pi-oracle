import { on } from "node:events";
import { existsSync, realpathSync, watch } from "node:fs";
import { appendFile, readFile, rm, watch as watchDir } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { hasProviderAuthState, readProviderAuthMeta } from "./auth.ts";
import { BrowserSession } from "./browser.ts";
import { getOracleJobsDir, getOracleStatePath, getProviderSpec } from "./config.ts";
import {
  acquireExclusiveProcessLock,
  getJobJsonPath,
  getWorkerLockPath,
  isJobCancelRequested,
  isJobWorkerAlive,
  isTerminalStatus,
  listJobs,
  normalizeConversationKey,
  readJobFromDir,
  releaseExclusiveProcessLock,
  removeRetainedArchive,
  writeJsonAtomic,
  writeTextAtomic,
  type OracleJob,
  type OracleJobPhase,
  type ProcessLockInfo,
} from "./jobs.ts";
import { chatgptDriver } from "./providers/chatgpt.ts";
import { grokDriver } from "./providers/grok.ts";
import type { ProviderDriver, ProviderRunResult } from "./providers/types.ts";

async function appendLog(logPath: string, line: string): Promise<void> {
  const stamp = new Date().toISOString();
  await appendFile(logPath, `[${stamp}] ${line}\n`, { mode: 0o600 }).catch(() => undefined);
}

function isEarlierJob(a: OracleJob, b: OracleJob): boolean {
  const timeDiff = Date.parse(a.createdAt) - Date.parse(b.createdAt);
  if (timeDiff !== 0) {
    return timeDiff < 0;
  }
  return a.id.localeCompare(b.id) < 0;
}

function conversationKey(job: OracleJob): string | undefined {
  const id = normalizeConversationKey(job.chatUrl, job.conversationId);
  return id === undefined || id === "" ? undefined : `${job.provider}:${id}`;
}

async function hasCapacity(job: OracleJob): Promise<boolean> {
  const active: OracleJob[] = [];
  for (const other of listJobs({ includeAllProjects: true })) {
    if (other.id !== job.id && !isTerminalStatus(other.status) && (await isJobWorkerAlive(other))) {
      active.push(other);
    }
  }
  return hasAvailableSlot(job, active);
}

function hasAvailableSlot(job: OracleJob, active: OracleJob[]): boolean {
  const running = active.filter((other) => other.status === "running");
  const busy = new Set(running.map(conversationKey).filter(Boolean));
  let occupied = running.length;
  const currentKey = conversationKey(job);
  // Give earlier runnable jobs priority without reserving slots for blocked conversations.
  for (const other of active.reverse()) {
    if (other.status !== "queued" || !isEarlierJob(other, job)) {
      continue;
    }
    if (occupied >= other.browserConfig.maxConcurrentJobs) {
      continue;
    }
    const key = conversationKey(other);
    if (key !== undefined && busy.has(key)) {
      continue;
    }
    if (key !== undefined) {
      busy.add(key);
    }
    occupied++;
  }
  return (
    occupied < job.browserConfig.maxConcurrentJobs &&
    (currentKey === undefined || !busy.has(currentKey))
  );
}

function isCapacityEvent(filename: unknown): boolean {
  return (
    filename === null ||
    filename === undefined ||
    filename === "" ||
    (typeof filename === "string" &&
      ["job.json", "cancel", "admission.lock"].includes(basename(filename)))
  );
}

const CAPACITY_POLL_MS = 15_000;

async function* capacityChecks(jobsRoot: string, signal: AbortSignal) {
  // Re-check periodically in case a competing worker dies via SIGKILL without touching jobsRoot.
  const cycleSignal = AbortSignal.any([signal, AbortSignal.timeout(CAPACITY_POLL_MS)]);
  let watcher;
  try {
    watcher = watch(jobsRoot, { recursive: true });
    const events = on(watcher, "change", { signal: cycleSignal, close: ["close"] });
    // Recheck after arming the watcher so no change can be missed.
    yield;
    for await (const [, filename] of events) {
      if (isCapacityEvent(filename)) {
        yield;
      }
    }
  } catch {
    signal.throwIfAborted();
  } finally {
    watcher?.close();
  }
  if (!cycleSignal.aborted) {
    // Native watching failed. Keep the worker alive without spinning on repeated errors.
    await sleep(CAPACITY_POLL_MS, undefined, { signal });
  }
}

async function claimCapacitySlot(
  job: OracleJob,
  jobDir: string,
  signal: AbortSignal,
  start: () => Promise<void>,
): Promise<void> {
  const jobsRoot = getOracleJobsDir();
  const lockPath = join(jobsRoot, "admission.lock");
  const tryStart = async () => {
    signal.throwIfAborted();
    if (isJobCancelRequested(jobDir)) {
      throw new Error("Cancelled before start.");
    }
    if (!(await hasCapacity(job))) {
      return false;
    }
    const lock = await acquireExclusiveProcessLock(lockPath);
    if (!lock) {
      return false;
    }
    try {
      // Every worker rechecks capacity and publishes "running" under the same lock.
      if (!(await hasCapacity(job))) {
        return false;
      }
      signal.throwIfAborted();
      if (isJobCancelRequested(jobDir)) {
        throw new Error("Cancelled before start.");
      }
      await start();
      return true;
    } finally {
      await releaseExclusiveProcessLock(lockPath, lock.nonce);
    }
  };
  while (!(await tryStart())) {
    for await (const _ of capacityChecks(jobsRoot, signal)) {
      if (await tryStart()) {
        return;
      }
    }
  }
}

function isDriver(value: unknown): value is ProviderDriver {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    "run" in value &&
    typeof value.run === "function"
  );
}

async function loadProviderDriver(
  provider: OracleJob["provider"],
  overrideModulePath?: string,
): Promise<ProviderDriver> {
  if (overrideModulePath !== undefined && overrideModulePath !== "") {
    const moduleUrl = pathToFileURL(resolve(overrideModulePath)).href;
    const loaded: unknown = await import(moduleUrl);
    if (
      typeof loaded === "object" &&
      loaded !== null &&
      "default" in loaded &&
      isDriver(loaded.default)
    ) {
      return loaded.default;
    }
    if (isDriver(loaded)) {
      return { run: loaded.run };
    }
    throw new Error(`Provider module ${moduleUrl} does not export a valid ProviderDriver.`);
  }
  return provider === "chatgpt" ? chatgptDriver : grokDriver;
}

export interface RunWorkerOptions {
  driver?: ProviderDriver;
  skipAuthStateCheck?: boolean;
  watchDirectory?: typeof watchDir;
}

function watchCancellation(jobDir: string, watchJobDir = watchDir) {
  const controller = new AbortController();
  let cancelFallbackPoll: NodeJS.Timeout | undefined;
  const stopCancelFallback = () => {
    if (cancelFallbackPoll !== undefined) {
      clearInterval(cancelFallbackPoll);
      cancelFallbackPoll = undefined;
    }
  };
  const abort = () => {
    stopCancelFallback();
    controller.abort();
  };
  const checkCancelMarker = () => {
    if (isJobCancelRequested(jobDir)) {
      abort();
    }
  };
  const cancelWatchController = new AbortController();
  const startCancelFallback = () => {
    checkCancelMarker();
    if (
      cancelWatchController.signal.aborted ||
      controller.signal.aborted ||
      cancelFallbackPoll !== undefined
    ) {
      return;
    }
    cancelFallbackPoll = setInterval(checkCancelMarker, 100).unref();
  };
  process.on("SIGTERM", abort);
  process.on("SIGINT", abort);
  let cancelWatcher: AsyncIterable<unknown> | undefined;
  try {
    cancelWatcher = watchJobDir(jobDir, {
      signal: cancelWatchController.signal,
      persistent: false,
    });
  } catch {
    startCancelFallback();
  }
  checkCancelMarker();
  const monitor = async (events: AsyncIterable<unknown>) => {
    for await (const _ of events) {
      checkCancelMarker();
      if (controller.signal.aborted) {
        break;
      }
    }
    startCancelFallback();
  };
  if (cancelWatcher && !controller.signal.aborted) {
    monitor(cancelWatcher).catch(startCancelFallback);
  }
  return {
    signal: controller.signal,
    checkCancelMarker,
    stopWatching() {
      cancelWatchController.abort();
      stopCancelFallback();
    },
    removeSignalHandlers() {
      process.off("SIGTERM", abort);
      process.off("SIGINT", abort);
    },
  };
}

function openSession(job: OracleJob, skipAuthStateCheck?: boolean): BrowserSession {
  const spec = getProviderSpec(job.provider);
  if (skipAuthStateCheck !== true && !hasProviderAuthState(job.provider)) {
    throw new Error(
      `No saved ${spec.label} authentication found. Run /oracle-auth ${job.provider} first.`,
    );
  }

  const statePath = getOracleStatePath(job.provider);
  const meta = readProviderAuthMeta(job.provider);
  const userAgent = job.browserConfig.userAgent ?? meta?.userAgent;
  return new BrowserSession(`oracle-${job.id.slice(0, 12)}`, {
    statePath: existsSync(statePath) ? statePath : undefined,
    headed: job.browserConfig.runMode === "headed",
    userAgent,
    executablePath: job.browserConfig.executablePath,
    args: job.browserConfig.args,
    idleTimeout: job.browserConfig.idleTimeout,
  });
}

function completionPatch(
  job: OracleJob,
  result: ProviderRunResult,
  warnings: string[],
): Partial<OracleJob> {
  const mergedWarnings = [...warnings, ...(result.artifactWarnings ?? [])];
  const chatUrl = result.chatUrl ?? job.chatUrl;
  const conversationId = normalizeConversationKey(
    chatUrl,
    result.conversationId ?? job.conversationId,
  );
  return {
    status: "complete",
    phase: "complete",
    completedAt: new Date().toISOString(),
    chatUrl,
    conversationId,
    artifacts: result.artifacts,
    artifactWarnings: mergedWarnings.length > 0 ? mergedWarnings : undefined,
    error: undefined,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function failureDetails(error: unknown, cancelled: boolean) {
  if (cancelled) {
    return { status: "cancelled", message: "Cancelled by user.", line: "Cancelled." } as const;
  }
  const message = errorMessage(error);
  const detail = error instanceof Error ? (error.stack ?? error.message) : message;
  return { status: "failed", message, line: `Failed: ${detail}` } as const;
}

export async function runWorkerJob(
  jobDir: string,
  options: RunWorkerOptions = {},
): Promise<OracleJob> {
  const initial = readJobFromDir(jobDir);
  if (!initial) {
    throw new Error(`No valid job.json found in ${jobDir}`);
  }
  if (isTerminalStatus(initial.status)) {
    return initial;
  }

  const lockPath = getWorkerLockPath(jobDir);
  const lock = await acquireExclusiveProcessLock(lockPath);
  if (!lock) {
    // Another live worker already owns this job; exit without mutating job.json.
    return readJobFromDir(jobDir) ?? initial;
  }

  const latestBeforeClaim = readJobFromDir(jobDir) ?? initial;
  if (isTerminalStatus(latestBeforeClaim.status)) {
    await releaseExclusiveProcessLock(lockPath, lock.nonce);
    return latestBeforeClaim;
  }
  return runClaimedJob(jobDir, latestBeforeClaim, lockPath, lock, options);
}

async function runClaimedJob(
  jobDir: string,
  latestBeforeClaim: OracleJob,
  lockPath: string,
  lock: ProcessLockInfo,
  options: RunWorkerOptions,
): Promise<OracleJob> {
  const launchNonce = process.env.PI_ORACLE_WORKER_NONCE?.trim() ?? "";
  const nonce = launchNonce === "" ? lock.nonce : launchNonce;
  let job: OracleJob = {
    ...latestBeforeClaim,
    workerPid: process.pid,
    workerStartToken: lock.startToken,
    workerNonce: nonce,
    updatedAt: new Date().toISOString(),
  };
  const cancellation = watchCancellation(jobDir, options.watchDirectory);
  const { signal, checkCancelMarker } = cancellation;

  const persist = async (patch: Partial<OracleJob>): Promise<void> => {
    job = { ...job, ...patch, updatedAt: new Date().toISOString() };
    await writeJsonAtomic(getJobJsonPath(jobDir), job);
  };

  const log = (line: string) => appendLog(job.workerLogPath, line);
  const warnings: string[] = [];

  let session: BrowserSession | undefined;
  try {
    await persist({
      workerPid: process.pid,
      workerStartToken: lock.startToken,
      workerNonce: nonce,
    });
    await log(`Worker started (pid=${process.pid}, provider=${job.provider}, job=${job.id})`);

    if (signal.aborted || isJobCancelRequested(jobDir)) {
      throw new Error("Cancelled before start.");
    }

    await claimCapacitySlot(job, jobDir, signal, () =>
      persist({
        status: "running",
        phase: "starting",
        startedAt: new Date().toISOString(),
      }),
    );
    signal.throwIfAborted();

    const prompt = await readFile(job.promptPath, "utf8");
    const driver =
      options.driver ??
      (await loadProviderDriver(job.provider, process.env.PI_ORACLE_DRIVER_MODULE));
    signal.throwIfAborted();
    session = openSession(job, options.skipAuthStateCheck);

    const result = await driver.run({
      job,
      session,
      prompt,
      archivePath: job.archivePath,
      artifactsDir: job.artifactsDir,
      signal,
      onPhase: async (phase: OracleJobPhase) => {
        await persist({ phase });
        await log(`Phase -> ${phase}`);
      },
      onConversation: async (info) => {
        const derivedId =
          normalizeConversationKey(info.chatUrl, info.conversationId) ?? job.conversationId;
        await persist({
          chatUrl: info.chatUrl,
          conversationId: derivedId,
        });
        await log(`Conversation -> ${info.chatUrl}`);
      },
      onArchiveUploaded: async () => {
        if (typeof job.archivePath !== "string" || job.archivePath === "") {
          return;
        }
        try {
          await rm(job.archivePath, { force: true });
          if (existsSync(job.archivePath)) {
            throw new Error(`Archive still exists after unlink: ${job.archivePath}`);
          }
          await persist({ archiveDeletedAfterUpload: true });
          await log("Uploaded archive deleted from local disk.");
        } catch (error) {
          const msg = `Failed to delete uploaded archive ${job.archivePath}: ${errorMessage(error)}`;
          warnings.push(msg);
          await persist({ archiveDeletedAfterUpload: false });
          await log(`Warning: ${msg}`);
        }
      },
      log,
    });

    checkCancelMarker();
    signal.throwIfAborted();
    await writeTextAtomic(job.responsePath, `${result.responseText.trim()}\n`);
    await persist(completionPatch(job, result, warnings));
    await log(
      `Completed cleanly (${result.responseText.length} chars, ${result.artifacts.length} artifacts).`,
    );
    return job;
  } catch (error) {
    const { status, message, line } = failureDetails(
      error,
      signal.aborted || isJobCancelRequested(jobDir),
    );
    const now = new Date().toISOString();
    await log(line);
    await removeRetainedArchive(job);
    await persist({
      status,
      phase: status,
      completedAt: now,
      error: message,
    });
    return job;
  } finally {
    cancellation.stopWatching();
    try {
      if (session) {
        await session.close().catch(() => undefined);
      }
      await releaseExclusiveProcessLock(lockPath, lock.nonce);
    } finally {
      cancellation.removeSignalHandlers();
    }
  }
}

function isDirectEntry(scriptPath: string | undefined): scriptPath is string {
  if (scriptPath === undefined || scriptPath === "") {
    return false;
  }
  try {
    return realpathSync(resolve(scriptPath)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(scriptPath) === resolve(fileURLToPath(import.meta.url));
  }
}

if (isDirectEntry(process.argv[1])) {
  const targetJobDir = process.argv[2];
  if (targetJobDir === undefined || targetJobDir === "") {
    console.error(`Usage: node ${basename(process.argv[1])} <job-dir>`);
    process.exit(2);
  }
  if (process.argv[3] === "--wait-for-launch") {
    const launched = await new Promise<boolean>((resolveLaunch) => {
      process.once("message", (message) => resolveLaunch(message === "start"));
      process.once("disconnect", () => resolveLaunch(false));
    });
    if (!launched) {
      process.exit(1);
    }
  }
  try {
    const finalJob = await runWorkerJob(resolve(targetJobDir));
    process.exit(finalJob.status === "complete" ? 0 : 1);
  } catch (error) {
    await appendFile(
      join(resolve(targetJobDir), "logs", "worker.log"),
      `[${new Date().toISOString()}] Fatal worker error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
    ).finally(() => process.exit(1));
  }
}

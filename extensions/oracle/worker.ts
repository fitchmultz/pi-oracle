import { on } from "node:events";
import { existsSync, realpathSync, watch } from "node:fs";
import { appendFile, readFile, rm, watch as watchDir } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { hasProviderAuthState, readProviderAuthMeta } from "./auth.ts";
import { BrowserSession } from "./browser.ts";
import { getOracleJobsDir, getOracleStatePath, getProviderSpec } from "./config.ts";
import {
  acquireExclusiveProcessLock,
  getJobJsonPath,
  getProcessStartToken,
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
} from "./jobs.ts";
import chatgptDriver from "./providers/chatgpt.ts";
import grokDriver from "./providers/grok.ts";
import type { ProviderDriver } from "./providers/types.ts";

async function appendLog(logPath: string, line: string): Promise<void> {
  const stamp = new Date().toISOString();
  await appendFile(logPath, `[${stamp}] ${line}\n`, { mode: 0o600 }).catch(() => undefined);
}

function isEarlierJob(a: OracleJob, b: OracleJob): boolean {
  const timeDiff = Date.parse(a.createdAt) - Date.parse(b.createdAt);
  if (timeDiff !== 0) return timeDiff < 0;
  return a.id.localeCompare(b.id) < 0;
}

function conversationKey(job: OracleJob): string | undefined {
  const id = normalizeConversationKey(job.chatUrl, job.conversationId);
  return id ? `${job.provider}:${id}` : undefined;
}

async function hasCapacity(job: OracleJob): Promise<boolean> {
  const active: OracleJob[] = [];
  for (const other of listJobs({ includeAllProjects: true })) {
    if (other.id !== job.id && !isTerminalStatus(other.status) && await isJobWorkerAlive(other)) {
      active.push(other);
    }
  }
  const running = active.filter((other) => other.status === "running");
  const busy = new Set(running.map(conversationKey).filter(Boolean));
  let occupied = running.length;
  const currentKey = conversationKey(job);
  // Give earlier runnable jobs priority without reserving slots for blocked conversations.
  for (const other of active.reverse()) {
    if (other.status !== "queued" || !isEarlierJob(other, job)) continue;
    if (occupied >= other.browserConfig.maxConcurrentJobs) continue;
    const key = conversationKey(other);
    if (key && busy.has(key)) continue;
    if (key) busy.add(key);
    occupied++;
  }
  return occupied < job.browserConfig.maxConcurrentJobs && (!currentKey || !busy.has(currentKey));
}

async function claimCapacitySlot(job: OracleJob, jobDir: string, signal: AbortSignal, start: () => Promise<void>): Promise<void> {
  const jobsRoot = getOracleJobsDir();
  const lockPath = join(jobsRoot, "admission.lock");
  const tryStart = async () => {
    signal.throwIfAborted();
    if (isJobCancelRequested(jobDir)) throw new Error("Cancelled before start.");
    if (!await hasCapacity(job)) return false;
    const lock = await acquireExclusiveProcessLock(lockPath);
    if (!lock) return false;
    try {
      // Every worker rechecks capacity and publishes "running" under the same lock.
      if (!await hasCapacity(job)) return false;
      signal.throwIfAborted();
      if (isJobCancelRequested(jobDir)) throw new Error("Cancelled before start.");
      await start();
      return true;
    } finally {
      await releaseExclusiveProcessLock(lockPath, lock.nonce);
    }
  };
  if (await tryStart()) return;

  while (!signal.aborted) {
    // Re-check periodically in case a competing worker dies via SIGKILL without touching jobsRoot.
    const cycleSignal = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
    const watcher = watch(jobsRoot, { recursive: true });
    const events = on(watcher, "change", { signal: cycleSignal, close: ["close"] });
    try {
      if (await tryStart()) return;
      for await (const [, filename] of events) {
        if (filename && !["job.json", "cancel", "admission.lock"].includes(basename(filename))) continue;
        if (await tryStart()) return;
      }
    } catch (error) {
      if (signal.aborted) throw error;
      if ((error as NodeJS.ErrnoException)?.name !== "AbortError" && (error as NodeJS.ErrnoException)?.name !== "TimeoutError") {
        throw error;
      }
    } finally {
      watcher.close();
    }
  }
}

async function loadProviderDriver(provider: OracleJob["provider"], overrideModulePath?: string): Promise<ProviderDriver> {
  if (overrideModulePath) {
    const moduleUrl = pathToFileURL(resolve(overrideModulePath)).href;
    const loaded = (await import(moduleUrl)) as { default?: ProviderDriver; run?: ProviderDriver["run"] };
    if (loaded.default && typeof loaded.default.run === "function") return loaded.default;
    if (typeof loaded.run === "function") return { run: loaded.run };
    throw new Error(`Provider module ${moduleUrl} does not export a valid ProviderDriver.`);
  }
  return provider === "chatgpt" ? chatgptDriver : grokDriver;
}

export interface RunWorkerOptions {
  driver?: ProviderDriver;
  skipAuthStateCheck?: boolean;
  watchDirectory?: typeof watchDir;
}

export async function runWorkerJob(jobDir: string, options: RunWorkerOptions = {}): Promise<OracleJob> {
  const initial = readJobFromDir(jobDir);
  if (!initial) throw new Error(`No valid job.json found in ${jobDir}`);
  if (isTerminalStatus(initial.status)) return initial;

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

  const launchNonce = process.env.PI_ORACLE_WORKER_NONCE?.trim();
  const launchedStartToken = launchNonce && latestBeforeClaim.workerNonce === launchNonce && latestBeforeClaim.workerPid === process.pid
    ? latestBeforeClaim.workerStartToken
    : undefined;
  const startToken = lock.startToken ?? launchedStartToken ?? await getProcessStartToken(process.pid);
  const nonce = launchNonce || lock.nonce;

  let job: OracleJob = {
    ...latestBeforeClaim,
    workerPid: process.pid,
    workerStartToken: startToken,
    workerNonce: nonce,
    updatedAt: new Date().toISOString(),
  };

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
    if (isJobCancelRequested(jobDir)) abort();
  };
  const cancelWatchController = new AbortController();
  const startCancelFallback = () => {
    checkCancelMarker();
    if (cancelWatchController.signal.aborted || controller.signal.aborted || cancelFallbackPoll !== undefined) return;
    cancelFallbackPoll = setInterval(checkCancelMarker, 100).unref();
  };
  process.once("SIGTERM", abort);
  process.once("SIGINT", abort);
  const watchJobDir = options.watchDirectory ?? watchDir;
  let cancelWatcher: AsyncIterable<unknown> | undefined;
  try {
    cancelWatcher = watchJobDir(jobDir, { signal: cancelWatchController.signal, persistent: false });
  } catch {
    startCancelFallback();
  }
  checkCancelMarker();
  if (cancelWatcher && !controller.signal.aborted) {
    void (async () => {
      try {
        for await (const _ of cancelWatcher) {
          checkCancelMarker();
          if (controller.signal.aborted) break;
        }
        startCancelFallback();
      } catch {
        startCancelFallback();
      }
    })();
  }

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
      workerStartToken: startToken,
      workerNonce: nonce,
    });
    await log(`Worker started (pid=${process.pid}, provider=${job.provider}, job=${job.id})`);

    if (controller.signal.aborted || isJobCancelRequested(jobDir)) {
      throw new Error("Cancelled before start.");
    }

    await claimCapacitySlot(job, jobDir, controller.signal, () => persist({
      status: "running",
      phase: "starting",
      startedAt: new Date().toISOString(),
    }));
    controller.signal.throwIfAborted();

    const prompt = await readFile(job.promptPath, "utf8");
    const driver = options.driver ?? (await loadProviderDriver(job.provider, process.env.PI_ORACLE_DRIVER_MODULE));
    controller.signal.throwIfAborted();

    const spec = getProviderSpec(job.provider);
    if (!options.skipAuthStateCheck && !hasProviderAuthState(job.provider)) {
      throw new Error(`No saved ${spec.label} authentication found. Run /oracle-auth ${job.provider} first.`);
    }

    const statePath = getOracleStatePath(job.provider);
    const meta = readProviderAuthMeta(job.provider);
    const userAgent = job.browserConfig.userAgent ?? meta?.userAgent;

    session = new BrowserSession(`oracle-${job.id.slice(0, 12)}`, {
      statePath: existsSync(statePath) ? statePath : undefined,
      headed: job.browserConfig.runMode === "headed",
      userAgent,
      executablePath: job.browserConfig.executablePath,
      args: job.browserConfig.args,
      idleTimeout: job.browserConfig.idleTimeout,
    });

    const result = await driver.run({
      job,
      session,
      prompt,
      archivePath: job.archivePath,
      artifactsDir: job.artifactsDir,
      signal: controller.signal,
      onPhase: async (phase: OracleJobPhase) => {
        await persist({ phase });
        await log(`Phase -> ${phase}`);
      },
      onConversation: async (info) => {
        const derivedId = normalizeConversationKey(info.chatUrl, info.conversationId) ?? job.conversationId;
        await persist({
          chatUrl: info.chatUrl,
          conversationId: derivedId,
        });
        await log(`Conversation -> ${info.chatUrl}`);
      },
      onArchiveUploaded: async () => {
        if (!job.archivePath) return;
        try {
          await rm(job.archivePath, { force: true });
          if (existsSync(job.archivePath)) {
            throw new Error(`Archive still exists after unlink: ${job.archivePath}`);
          }
          await persist({ archiveDeletedAfterUpload: true });
          await log("Uploaded archive deleted from local disk.");
        } catch (error) {
          const msg = `Failed to delete uploaded archive ${job.archivePath}: ${error instanceof Error ? error.message : String(error)}`;
          warnings.push(msg);
          await persist({ archiveDeletedAfterUpload: false });
          await log(`Warning: ${msg}`);
        }
      },
      log,
    });

    checkCancelMarker();
    controller.signal.throwIfAborted();
    await writeTextAtomic(job.responsePath, `${result.responseText.trim()}\n`);
    const mergedWarnings = [...warnings, ...(result.artifactWarnings ?? [])];
    const finalChatUrl = result.chatUrl ?? job.chatUrl;
    const finalConvId = normalizeConversationKey(finalChatUrl, result.conversationId ?? job.conversationId);
    const now = new Date().toISOString();
    await persist({
      status: "complete",
      phase: "complete",
      completedAt: now,
      chatUrl: finalChatUrl,
      conversationId: finalConvId,
      artifacts: result.artifacts,
      artifactWarnings: mergedWarnings.length ? mergedWarnings : undefined,
      error: undefined,
    });
    await log(`Completed cleanly (${result.responseText.length} chars, ${result.artifacts.length} artifacts).`);
    return job;
  } catch (error) {
    const cancelled = controller.signal.aborted || isJobCancelRequested(jobDir);
    const message = cancelled
      ? "Cancelled by user."
      : error instanceof Error
        ? error.message
        : String(error);
    const now = new Date().toISOString();
    await log(cancelled ? "Cancelled." : `Failed: ${error instanceof Error ? (error.stack ?? error.message) : message}`);
    await removeRetainedArchive(job);
    await persist({
      status: cancelled ? "cancelled" : "failed",
      phase: cancelled ? "cancelled" : "failed",
      completedAt: now,
      error: message,
    });
    return job;
  } finally {
    cancelWatchController.abort();
    stopCancelFallback();
    process.off("SIGTERM", abort);
    process.off("SIGINT", abort);
    if (session) {
      await session.close().catch(() => undefined);
    }
    await releaseExclusiveProcessLock(lockPath, lock.nonce);
  }
}

const isDirectEntry =
  Boolean(process.argv[1]) &&
  (() => {
    try {
      return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
    } catch {
      return resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
    }
  })();

if (isDirectEntry) {
  const targetJobDir = process.argv[2];
  if (!targetJobDir) {
    console.error("Usage: node worker.ts <job-dir>");
    process.exit(2);
  }
  if (process.argv[3] === "--wait-for-launch") {
    const launched = await new Promise<boolean>((resolveLaunch) => {
      process.once("message", (message) => resolveLaunch(message === "start"));
      process.once("disconnect", () => resolveLaunch(false));
    });
    if (!launched) process.exit(1);
  }
  runWorkerJob(resolve(targetJobDir))
    .then((finalJob) => {
      process.exit(finalJob.status === "complete" ? 0 : 1);
    })
    .catch((error) => {
      appendFile(
        join(resolve(targetJobDir), "logs", "worker.log"),
        `[${new Date().toISOString()}] Fatal worker error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
      ).finally(() => process.exit(1));
    });
}

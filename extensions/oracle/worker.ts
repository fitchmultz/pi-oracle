import { existsSync } from "node:fs";
import { appendFile, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { hasProviderAuthState, readProviderAuthMeta } from "./auth.ts";
import { BrowserSession } from "./browser.ts";
import { getOracleStatePath, getProviderSpec } from "./config.ts";
import {
  getJobJsonPath,
  isJobCancelRequested,
  isProcessAlive,
  isTerminalStatus,
  listJobs,
  readJobFromDir,
  writeJsonAtomic,
  type OracleJob,
  type OracleJobPhase,
} from "./jobs.ts";
import type { ProviderDriver } from "./providers/types.ts";

const SLOT_POLL_MS = 2_000;

async function appendLog(logPath: string, line: string): Promise<void> {
  const stamp = new Date().toISOString();
  await appendFile(logPath, `[${stamp}] ${line}\n`, { mode: 0o600 }).catch(() => undefined);
}

async function writeTextAtomic(filePath: string, text: string): Promise<void> {
  const tempPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tempPath, text, { mode: 0o600 });
  await rename(tempPath, filePath);
}

const FRESH_JOB_GRACE_MS = 5_000;

function isEarlierJob(a: OracleJob, b: OracleJob): boolean {
  const timeDiff = Date.parse(a.createdAt) - Date.parse(b.createdAt);
  if (timeDiff !== 0) return timeDiff < 0;
  return a.id.localeCompare(b.id) < 0;
}

function activeCompetitors(currentJob: OracleJob): { runningCount: number; sameConversationBusy: boolean } {
  const all = listJobs({ includeAllProjects: true });
  const now = Date.now();
  let occupiedSlots = 0;
  let sameConversationBusy = false;

  for (const other of all) {
    if (other.id === currentJob.id) continue;
    if (isTerminalStatus(other.status)) continue;
    const alive = other.workerPid
      ? isProcessAlive(other.workerPid)
      : now - Date.parse(other.createdAt) < FRESH_JOB_GRACE_MS;
    if (!alive) continue;

    const blocksCurrent = other.status === "running" || isEarlierJob(other, currentJob);
    if (!blocksCurrent) continue;

    occupiedSlots += 1;
    if (
      currentJob.conversationId &&
      other.conversationId &&
      other.provider === currentJob.provider &&
      other.conversationId === currentJob.conversationId
    ) {
      sameConversationBusy = true;
    }
  }

  return { runningCount: occupiedSlots, sameConversationBusy };
}

async function loadProviderDriver(provider: OracleJob["provider"], overrideModulePath?: string): Promise<ProviderDriver> {
  const moduleUrl = overrideModulePath
    ? new URL(`file://${resolve(overrideModulePath)}`).href
    : new URL(`./providers/${provider}.ts`, import.meta.url).href;
  const loaded = (await import(moduleUrl)) as { default?: ProviderDriver; run?: ProviderDriver["run"] };
  if (loaded.default && typeof loaded.default.run === "function") return loaded.default;
  if (typeof loaded.run === "function") return { run: loaded.run };
  throw new Error(`Provider module ${moduleUrl} does not export a valid ProviderDriver.`);
}

export interface RunWorkerOptions {
  driver?: ProviderDriver;
  skipAuthStateCheck?: boolean;
}

export async function runWorkerJob(jobDir: string, options: RunWorkerOptions = {}): Promise<OracleJob> {
  const initial = readJobFromDir(jobDir);
  if (!initial) throw new Error(`No valid job.json found in ${jobDir}`);
  if (isTerminalStatus(initial.status)) return initial;

  let job: OracleJob = {
    ...initial,
    workerPid: process.pid,
    updatedAt: new Date().toISOString(),
  };

  const controller = new AbortController();
  let cancelledBySignal = false;
  const onSignal = () => {
    cancelledBySignal = true;
    controller.abort();
  };
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);

  // Poll the cancel sentinel file while the worker is running so cancellation is responsive even without signals.
  const cancelPoll = setInterval(() => {
    if (isJobCancelRequested(jobDir)) {
      cancelledBySignal = true;
      controller.abort();
    }
  }, 1_000);
  cancelPoll.unref();

  const persist = async (patch: Partial<OracleJob>): Promise<void> => {
    job = { ...job, ...patch, updatedAt: new Date().toISOString() };
    await writeJsonAtomic(getJobJsonPath(jobDir), job);
  };

  const log = (line: string) => appendLog(job.workerLogPath, line);

  let session: BrowserSession | undefined;
  try {
    await persist({ workerPid: process.pid });
    await log(`Worker started (pid=${process.pid}, provider=${job.provider}, job=${job.id})`);

    // Wait cleanly for concurrency capacity or same-conversation turn completion.
    while (!controller.signal.aborted && !isJobCancelRequested(jobDir)) {
      const { runningCount, sameConversationBusy } = activeCompetitors(job);
      if (runningCount < job.browserConfig.maxConcurrentJobs && !sameConversationBusy) break;
      await sleep(SLOT_POLL_MS, undefined, { signal: controller.signal });
    }

    if (controller.signal.aborted || isJobCancelRequested(jobDir)) {
      throw new Error("Cancelled before start.");
    }

    await persist({
      status: "running",
      phase: "starting",
      startedAt: new Date().toISOString(),
    });

    const prompt = await readFile(job.promptPath, "utf8");
    const driver = options.driver ?? (await loadProviderDriver(job.provider, process.env.PI_ORACLE_DRIVER_MODULE));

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
        await persist({
          chatUrl: info.chatUrl,
          conversationId: info.conversationId ?? job.conversationId,
        });
        await log(`Conversation -> ${info.chatUrl}`);
      },
      onArchiveUploaded: async () => {
        if (job.archivePath) {
          await rm(job.archivePath, { force: true }).catch(() => undefined);
          await persist({ archiveDeletedAfterUpload: true });
          await log("Uploaded archive deleted from local disk.");
        }
      },
      log,
    });

    await writeTextAtomic(job.responsePath, `${result.responseText.trim()}\n`);
    const now = new Date().toISOString();
    await persist({
      status: "complete",
      phase: "complete",
      completedAt: now,
      chatUrl: result.chatUrl ?? job.chatUrl,
      conversationId: result.conversationId ?? job.conversationId,
      artifacts: result.artifacts,
      artifactWarnings: result.artifactWarnings?.length ? result.artifactWarnings : undefined,
      error: undefined,
    });
    await log(`Completed cleanly (${result.responseText.length} chars, ${result.artifacts.length} artifacts).`);
    return job;
  } catch (error) {
    const cancelled = cancelledBySignal || controller.signal.aborted || isJobCancelRequested(jobDir);
    const message = cancelled
      ? "Cancelled by user."
      : error instanceof Error
        ? error.message
        : String(error);
    const now = new Date().toISOString();
    await log(cancelled ? "Cancelled." : `Failed: ${error instanceof Error ? (error.stack ?? error.message) : message}`);
    await persist({
      status: cancelled ? "cancelled" : "failed",
      phase: cancelled ? "cancelled" : "failed",
      completedAt: now,
      error: message,
    });
    return job;
  } finally {
    clearInterval(cancelPoll);
    process.off("SIGTERM", onSignal);
    process.off("SIGINT", onSignal);
    if (session) {
      await session.close().catch(() => undefined);
    }
  }
}

const isDirectEntry =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  const targetJobDir = process.argv[2];
  if (!targetJobDir) {
    console.error("Usage: node worker.ts <job-dir>");
    process.exit(2);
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

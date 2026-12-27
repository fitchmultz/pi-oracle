import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import * as v from "valibot";
import {
  CHATGPT_TIERS,
  GROK_MODES,
  ORACLE_PROVIDERS,
  getOracleJobsDir,
  isRecord,
  type ChatGptTier,
  type GrokMode,
  type OracleConfig,
  type OracleProvider,
} from "./config.ts";
import { hasErrorCode } from "./process.ts";

const artifactSchema = v.object({
  name: v.string(),
  path: v.string(),
  bytes: v.number(),
  sha256: v.string(),
});
export type DownloadedArtifact = v.InferOutput<typeof artifactSchema>;

function isJobId(id: string): boolean {
  return id !== "" && !id.includes("..") && !/[/\\]/.test(id);
}

const jobSchema = v.object({
  id: v.pipe(v.string(), v.check(isJobId)),
  provider: v.picklist(ORACLE_PROVIDERS),
  tier: v.optional(v.picklist(CHATGPT_TIERS)),
  mode: v.optional(v.picklist(GROK_MODES)),
  status: v.picklist(["queued", "running", "complete", "failed", "cancelled"]),
  phase: v.picklist([
    "queued",
    "starting",
    "verifying_auth",
    "selecting_model",
    "uploading",
    "awaiting_response",
    "downloading_artifacts",
    "complete",
    "failed",
    "cancelled",
  ]),
  createdAt: v.string(),
  startedAt: v.exactOptional(v.string()),
  updatedAt: v.string(),
  completedAt: v.exactOptional(v.string()),
  cwd: v.string(),
  sessionId: v.optional(v.string()),
  sessionFile: v.optional(v.string()),
  promptPath: v.string(),
  archivePath: v.optional(v.string()),
  archiveSha256: v.optional(v.string()),
  archiveBytes: v.optional(v.number()),
  archiveFileCount: v.optional(v.number()),
  archiveDeletedAfterUpload: v.exactOptional(v.boolean()),
  responsePath: v.string(),
  artifactsDir: v.string(),
  artifacts: v.array(artifactSchema),
  artifactWarnings: v.optional(v.array(v.string())),
  workerLogPath: v.string(),
  workerPid: v.exactOptional(v.number()),
  workerStartToken: v.optional(v.string()),
  workerNonce: v.exactOptional(v.string()),
  followUpToJobId: v.optional(v.string()),
  chatUrl: v.optional(v.string()),
  conversationId: v.optional(v.string()),
  error: v.optional(v.string()),
  artifactsCapture: v.boolean(),
  browserConfig: v.object({
    runMode: v.picklist(["headless", "headed"]),
    maxConcurrentJobs: v.number(),
    idleTimeout: v.string(),
    executablePath: v.optional(v.string()),
    userAgent: v.optional(v.string()),
    args: v.array(v.string()),
  }),
  workerConfig: v.object({
    pollMs: v.number(),
    completionTimeoutMs: v.number(),
  }),
});
export type OracleJob = v.InferOutput<typeof jobSchema>;
export type OracleJobStatus = OracleJob["status"];
export type OracleJobPhase = OracleJob["phase"];

export function getJobDir(jobId: string, agentDir?: string): string {
  const root = resolve(getOracleJobsDir(agentDir));
  const jobDir = resolve(root, `oracle-${jobId}`);
  if (!isJobId(jobId) || dirname(jobDir) !== root) {
    throw new Error("Invalid Oracle job ID.");
  }
  return jobDir;
}

export function getJobJsonPath(jobDir: string): string {
  return join(jobDir, "job.json");
}

export async function writeTextAtomic(filePath: string, text: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  try {
    await writeFile(tempPath, text, { mode: 0o600 });
    await rename(tempPath, filePath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function writeJsonAtomic(filePath: string, value: unknown): Promise<void> {
  await writeTextAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

export function normalizeConversationKey(
  chatUrl?: string,
  conversationId?: string,
): string | undefined {
  const url = chatUrl?.trim();
  const id = conversationId?.trim();
  return conversationKey(url ?? "", id ?? "");
}

function conversationKey(url: string, id: string): string | undefined {
  if (url === "") {
    return id === "" ? undefined : id;
  }
  try {
    const parsed = new URL(url);
    const match = parsed.pathname.match(/\/(?:c|chat)\/([A-Za-z0-9_-]+)\/?$/i);
    if (match?.[1] !== undefined) {
      return match[1];
    }
    return id !== "" ? id : `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "");
  } catch {
    return id !== "" ? id : url;
  }
}

type JobReadResult =
  | { state: "ok"; job: OracleJob }
  | { state: "missing" }
  | { state: "unreadable"; error: unknown }
  | { state: "invalid"; reason: string };

export function readJobRecord(jobDir: string): JobReadResult {
  let text: string;
  try {
    text = readFileSync(getJobJsonPath(jobDir), "utf8");
  } catch (error) {
    return hasErrorCode(error, "ENOENT") ? { state: "missing" } : { state: "unreadable", error };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { state: "invalid", reason: "invalid JSON" };
  }
  // Older records may use null for jobs without an uploaded archive.
  if (isRecord(parsed) && parsed.archivePath === null) {
    delete parsed.archivePath;
  }
  return v.is(jobSchema, parsed)
    ? { state: "ok", job: parsed }
    : { state: "invalid", reason: "missing or invalid job fields" };
}

export function readJobFromDir(jobDir: string): OracleJob | undefined {
  const record = readJobRecord(jobDir);
  return record.state === "ok" ? record.job : undefined;
}

export function readJob(jobId: string, agentDir?: string): OracleJob | undefined {
  return readJobFromDir(getJobDir(jobId, agentDir));
}

export interface ListJobsOptions {
  agentDir?: string | undefined;
  cwd?: string;
  sessionId?: string | undefined;
  includeAllProjects?: boolean | undefined;
}

function outsideProject(job: OracleJob, options: ListJobsOptions): boolean {
  return (
    options.includeAllProjects !== true &&
    options.cwd !== undefined &&
    options.cwd !== "" &&
    resolve(job.cwd) !== resolve(options.cwd)
  );
}

export function listJobs(options: ListJobsOptions = {}): OracleJob[] {
  const jobsRoot = getOracleJobsDir(options.agentDir);
  let entries: string[];
  try {
    entries = readdirSync(jobsRoot);
  } catch {
    return [];
  }

  const jobs: OracleJob[] = [];
  for (const name of entries) {
    if (!name.startsWith("oracle-")) {
      continue;
    }
    const job = readJobFromDir(join(jobsRoot, name));
    if (!job) {
      continue;
    }
    if (outsideProject(job, options)) {
      continue;
    }
    if (
      options.sessionId !== undefined &&
      options.sessionId !== "" &&
      job.sessionId !== options.sessionId
    ) {
      continue;
    }
    jobs.push(job);
  }

  jobs.sort((a, b) => {
    const diff = Date.parse(b.createdAt) - Date.parse(a.createdAt);
    return diff === 0 || Number.isNaN(diff) ? b.id.localeCompare(a.id) : diff;
  });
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
  const notFound = {
    error: { code: "job_not_found" as const, message: `Oracle job not found: ${idOrPrefix}` },
  };
  if (!isJobId(needle)) {
    return notFound;
  }

  const exact = readJob(needle, options.agentDir);
  if (exact) {
    if (outsideProject(exact, options)) {
      return notFound;
    }
    return { job: exact };
  }

  const matches = listJobs(options).filter((job) => job.id.startsWith(needle));
  if (matches[0] && matches.length === 1) {
    return { job: matches[0] };
  }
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
  tier?: ChatGptTier | undefined;
  mode?: GrokMode | undefined;
  cwd: string;
  sessionId?: string | undefined;
  sessionFile?: string | undefined;
  prompt: string;
  archivePath?: string | undefined;
  archiveSha256?: string | undefined;
  archiveBytes?: number | undefined;
  archiveFileCount?: number | undefined;
  followUpToJobId?: string | undefined;
  chatUrl?: string | undefined;
  conversationId?: string | undefined;
  config: OracleConfig;
  agentDir?: string | undefined;
}

export async function createJobRecord(
  input: CreateJobInput,
): Promise<{ job: OracleJob; jobDir: string }> {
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

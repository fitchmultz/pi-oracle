import { existsSync, readFileSync } from "node:fs";
import type { JsonObject } from "@earendil-works/pi-ai";
import {
  type AgentToolResult,
  DEFAULT_MAX_BYTES,
  truncateHead,
  truncateLine,
} from "@earendil-works/pi-coding-agent";
import { hasProviderAuthState, readProviderAuthMeta } from "./auth.ts";
import { ORACLE_PROVIDERS, type OracleConfig } from "./config.ts";
import type { Static } from "typebox";
import type { READ_OUTPUT } from "./tool-output.ts";
import { isTerminalStatus, type OracleJob, type CreateJobInput } from "./jobs.ts";
import { hasErrorCode } from "./process.ts";

type ReadOutput = Static<typeof READ_OUTPUT>;
type CompleteResponse = Extract<ReadOutput, { responsePath: string }>;
export type ToolReply<T extends JsonObject> = AgentToolResult<T> & { structuredContent: T };

export function nonEmptyText(value: string | undefined): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function hasText(value: string | undefined): boolean {
  return nonEmptyText(value) !== undefined;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function accountLabel(hint: string | undefined): string {
  const label = nonEmptyText(hint);
  return label === undefined ? "" : ` (${label})`;
}

export function modelDetails({
  provider,
  tier,
  mode,
}: Pick<CreateJobInput, "provider" | "tier" | "mode">): Pick<
  CompleteResponse,
  "provider" | "tier" | "mode"
> {
  return {
    provider,
    ...(tier === undefined ? {} : { tier }),
    ...(mode === undefined ? {} : { mode }),
  };
}

export function reply<T extends JsonObject>(
  text: string,
  details: T,
  isError = false,
): ToolReply<T> {
  return {
    content: [{ type: "text", text }],
    details,
    structuredContent: details,
    ...(isError ? { isError } : {}),
  };
}

export function failure<const T extends JsonObject & { message: string }>(error: T): ToolReply<T> {
  return reply(error.message, error, true);
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KiB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

export function modelLabel(job: OracleJob): string {
  return job.provider === "chatgpt"
    ? `chatgpt/${job.tier ?? "pro"}`
    : `grok/${job.mode ?? "expert"}`;
}

function readLogTail(logPath: string, maxLines = 15): string {
  if (!existsSync(logPath)) {
    return "";
  }
  try {
    return readFileSync(logPath, "utf8").trim().split(/\r?\n/).slice(-maxLines).join("\n");
  } catch {
    return "";
  }
}

export function formatJobSummaryLine(job: OracleJob): string {
  const shortId = job.id.slice(0, 8);
  const parts = [shortId, modelLabel(job), job.status];
  if (!isTerminalStatus(job.status) && job.phase !== job.status) {
    parts.push(`(${job.phase})`);
  }
  if (job.artifacts.length > 0) {
    parts.push(`${job.artifacts.length} artifact${job.artifacts.length === 1 ? "" : "s"}`);
  }
  const chatUrl = nonEmptyText(job.chatUrl);
  if (chatUrl !== undefined) {
    parts.push(chatUrl);
  }
  const error = nonEmptyText(job.error);
  if (error !== undefined) {
    parts.push(`error: ${error}`);
  }
  return parts.join(" · ");
}

function readResponse(job: OracleJob) {
  try {
    return { text: readFileSync(job.responsePath, "utf8").trim(), failed: false };
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) {
      return { text: "", failed: false };
    }
    return {
      text: `Could not read the saved answer at ${job.responsePath}: ${errorMessage(error)}`,
      failed: true,
    };
  }
}

function formatResponse(job: OracleJob, text: string, wakeup: boolean) {
  const lines: string[] = [];
  const chatUrl = nonEmptyText(job.chatUrl);
  if (chatUrl !== undefined) {
    lines.push(`Conversation${wakeup ? " URL" : ""}: ${chatUrl}`);
  }
  if (job.artifacts.length > 0) {
    lines.push(wakeup ? `Artifacts (${job.artifacts.length}):` : "Artifacts:");
    for (const artifact of job.artifacts) {
      lines.push(`- ${artifact.name} (${formatBytes(artifact.bytes)}): ${artifact.path}`);
    }
  }
  if (wakeup && job.artifactWarnings !== undefined && job.artifactWarnings.length > 0) {
    lines.push(`Warnings: ${job.artifactWarnings.join("; ")}`);
  }
  return [...lines, "", text === "" ? "(empty response)" : text];
}

export function formatWakeupContent(job: OracleJob): string {
  const header = `Oracle job ${job.id} (${modelLabel(job)}) finished with status: ${job.status}.`;
  if (job.status === "complete") {
    const { text: responseText } = readResponse(job);
    const preview =
      responseText.length > 8_000
        ? `${responseText.slice(0, 8_000)}\n\n...[truncated; read full file at ${job.responsePath}]`
        : responseText;
    return [
      header,
      `Response file: ${job.responsePath}`,
      ...formatResponse(job, preview, true),
    ].join("\n");
  }
  const tail = readLogTail(job.workerLogPath, 10);
  const error = nonEmptyText(job.error);
  return [
    header,
    ...(error !== undefined ? [`Error: ${error}`] : []),
    `Worker log: ${job.workerLogPath}`,
    ...(tail !== "" ? ["", "Log tail:", tail] : []),
  ].join("\n");
}

export function formatStatusReport(cwd: string, jobs: OracleJob[], config: OracleConfig): string {
  const lines: string[] = ["Oracle status:"];
  const authSummary = ORACLE_PROVIDERS.map((provider) => {
    const ready = hasProviderAuthState(provider);
    const meta = readProviderAuthMeta(provider);
    const detail = ready ? `signed in${accountLabel(meta?.accountHint)}` : "not signed in";
    return `${provider}: ${detail}`;
  });
  lines.push(`Auth: ${authSummary.join(" | ")}`);
  lines.push(
    `Defaults: provider=${config.defaults.provider}, chatgpt=${config.defaults.chatgptTier}, grok=${config.defaults.grokMode}`,
  );
  lines.push("");

  if (jobs.length === 0) {
    lines.push(`No Oracle jobs found for ${cwd}.`);
    return lines.join("\n");
  }

  lines.push(`Jobs (${jobs.length}):`);
  for (const job of jobs.slice(0, 20)) {
    lines.push(`- ${formatJobSummaryLine(job)}`);
  }
  if (jobs.length > 20) {
    lines.push(`...and ${jobs.length - 20} older jobs.`);
  }
  return lines.join("\n");
}

export function activeJobText(job: OracleJob): string {
  return `Job ${job.id} (${modelLabel(job)}) is still ${job.status} (${job.phase}).`;
}

export function failedJobText(job: OracleJob): string {
  const tail = readLogTail(job.workerLogPath);
  const error = nonEmptyText(job.error);
  return [
    `Job ${job.id} ended with status: ${job.status}.`,
    ...(error !== undefined ? [`Error: ${error}`] : []),
    ...(tail !== "" ? ["", tail] : []),
  ].join("\n");
}

function completedJobText(job: OracleJob, responseText: string, truncated = false) {
  return [
    `Oracle job ${job.id} (${modelLabel(job)})`,
    ...formatResponse(job, responseText, false),
    ...(truncated ? [`[Response truncated. Read the full response at ${job.responsePath}.]`] : []),
  ].join("\n");
}

export function fullResponseText(job: OracleJob): string {
  return completedJobText(job, readResponse(job).text);
}

export function terminalJobResult(job: OracleJob): ToolReply<ReadOutput> {
  if (job.status !== "complete") {
    const payload = {
      jobId: job.id,
      status: job.status,
      ...(job.error === undefined ? {} : { error: job.error }),
      workerLogPath: job.workerLogPath,
    };
    return reply(failedJobText(job), payload, true);
  }
  const { text: response, failed } = readResponse(job);
  if (failed) {
    return reply(
      completedJobText(job, response),
      { jobId: job.id, status: job.status, error: response, workerLogPath: job.workerLogPath },
      true,
    );
  }
  const preview = truncateHead(response);
  const suffixBytes = Buffer.byteLength(truncateLine("ab", 1).text.slice(1), "utf8");
  const responseText = preview.firstLineExceedsLimit
    ? truncateLine(
        response,
        new TextEncoder().encodeInto(response, new Uint8Array(DEFAULT_MAX_BYTES - suffixBytes))
          .read,
      ).text
    : preview.content;
  const payload: CompleteResponse = {
    jobId: job.id,
    ...modelDetails(job),
    status: job.status,
    ...(job.chatUrl === undefined ? {} : { chatUrl: job.chatUrl }),
    responsePath: job.responsePath,
    artifacts: job.artifacts,
    ...(job.artifactWarnings === undefined ? {} : { artifactWarnings: job.artifactWarnings }),
    responseText,
    responseTruncated: preview.truncated,
  };
  return reply(completedJobText(job, responseText, preview.truncated), payload);
}

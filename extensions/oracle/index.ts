import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { StringEnum } from "@earendil-works/pi-ai";
import { DEFAULT_MAX_BYTES, truncateHead, truncateLine, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { fuzzyFilter, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { CANCEL_OUTPUT, PREFLIGHT_OUTPUT, READ_OUTPUT, STATUS_OUTPUT, SUBMIT_OUTPUT } from "./tool-output.ts";
import { archiveFilenameForJob, createContextArchive, OracleArchiveTooLargeError } from "./archive.ts";
import { authenticateProvider, hasProviderAuthState, readProviderAuthMeta } from "./auth.ts";
import { resolveAgentBrowserCommand } from "./browser.ts";
import {
  CHATGPT_TIERS,
  getProviderSpec,
  GROK_MODES,
  loadOracleConfig,
  normalizeChatGptTier,
  normalizeGrokMode,
  normalizeProvider,
  ORACLE_PROVIDERS,
  type ChatGptTier,
  type GrokMode,
  type OracleConfig,
  type OracleProvider,
} from "./config.ts";
import {
  cancelJob,
  claimJobNotification,
  cleanJobDir,
  createJobRecord,
  getJobDir,
  isJobWorkerAlive,
  isTerminalStatus,
  JobWatcher,
  listJobs,
  pruneExpiredJobs,
  reconcileDeadWorker,
  resolveJobByIdOrPrefix,
  spawnDetachedWorker,
  type JobLookupError,
  type OracleJob,
} from "./jobs.ts";

const BUNDLED_WORKER_SCRIPT_PATH = fileURLToPath(new URL("./worker.mjs", import.meta.url));
const SOURCE_WORKER_SCRIPT_PATH = fileURLToPath(new URL("./worker.ts", import.meta.url));

export function resolveWorkerScriptPath(
  sourcePath = SOURCE_WORKER_SCRIPT_PATH,
  bundledPath = BUNDLED_WORKER_SCRIPT_PATH,
): string {
  const inNodeModules = /[/\\]node_modules[/\\]/.test(sourcePath);
  if (inNodeModules) {
    if (existsSync(bundledPath)) return bundledPath;
    throw new Error(
      `Missing bundled Oracle worker (${bundledPath}). Reinstall pi-oracle or run "npm run build:worker".`,
    );
  }
  return existsSync(sourcePath) ? sourcePath : bundledPath;
}

export function parseChatGptConversationTarget(rawInput: string): { chatUrl: string; conversationId: string } | undefined {
  const trimmed = rawInput.trim();
  if (!trimmed) return undefined;
  if (/^[A-Za-z0-9_-]+$/.test(trimmed)) {
    return { conversationId: trimmed, chatUrl: `https://chatgpt.com/c/${trimmed}` };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:") return undefined;
  if (parsed.hostname.toLowerCase() !== "chatgpt.com") return undefined;
  const match = parsed.pathname.match(/^\/c\/([A-Za-z0-9_-]+)\/?$/);
  if (!match) return undefined;
  const conversationId = match[1]!;
  return { conversationId, chatUrl: `https://chatgpt.com/c/${conversationId}` };
}

const AUTH_COMPLETIONS = [
  { value: "chatgpt", label: "chatgpt", description: "Sign in to ChatGPT (chatgpt.com) in an isolated browser" },
  { value: "grok", label: "grok", description: "Sign in to Grok (grok.com) in an isolated browser" },
] as const;

const CLEAN_COMPLETIONS = [
  { value: "all", label: "all", description: "Remove all completed, failed, and cancelled Oracle jobs for this project" },
] as const;

interface CompletionOption {
  readonly value: string;
  readonly label: string;
  readonly description: string;
}

function fuzzyMatchOptions(prefix: string, options: readonly CompletionOption[]) {
  const leadingTrimmed = prefix.replace(/^\s+/, "");
  if (leadingTrimmed === "") {
    return options.map((opt) => ({ value: opt.value, label: opt.label, description: opt.description }));
  }
  if (/\s/.test(leadingTrimmed)) return null;

  const matches = fuzzyFilter([...options], leadingTrimmed, (opt) => opt.value);
  if (matches.length === 0) return null;
  return matches.map((opt) => ({ value: opt.value, label: opt.label, description: opt.description }));
}

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
type JsonObject = { [key: string]: JsonValue };

function toJsonObject(input: Record<string, unknown>): JsonObject {
  const out: JsonObject = {};
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) out[key] = value as JsonValue;
  }
  return out;
}

function getConfig(ctx: ExtensionContext): OracleConfig {
  return loadOracleConfig(ctx.cwd, { projectTrusted: ctx.isProjectTrusted() });
}

function jobLookupFailure(error: JobLookupError) {
  return {
    content: [{ type: "text" as const, text: error.message }],
    details: error,
    structuredContent: error,
    isError: true,
  };
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function modelLabel(job: OracleJob): string {
  return job.provider === "chatgpt" ? `chatgpt/${job.tier ?? "pro"}` : `grok/${job.mode ?? "expert"}`;
}

function readLogTail(logPath: string, maxLines = 15): string {
  if (!existsSync(logPath)) return "";
  try {
    return readFileSync(logPath, "utf8").trim().split(/\r?\n/).slice(-maxLines).join("\n");
  } catch {
    return "";
  }
}

function formatJobSummaryLine(job: OracleJob): string {
  const shortId = job.id.slice(0, 8);
  const parts = [`${shortId}`, modelLabel(job), job.status];
  if (!isTerminalStatus(job.status) && job.phase !== job.status) parts.push(`(${job.phase})`);
  if (job.artifacts.length > 0) parts.push(`${job.artifacts.length} artifact${job.artifacts.length === 1 ? "" : "s"}`);
  if (job.chatUrl) parts.push(job.chatUrl);
  if (job.error) parts.push(`error: ${job.error}`);
  return parts.join(" · ");
}

function formatWakeupContent(job: OracleJob): string {
  const header = `Oracle job ${job.id} (${modelLabel(job)}) finished with status: ${job.status}.`;
  if (job.status === "complete") {
    const responseText = existsSync(job.responsePath) ? readFileSync(job.responsePath, "utf8").trim() : "";
    const preview = responseText.length > 8_000 ? `${responseText.slice(0, 8_000)}\n\n...[truncated; read full file at ${job.responsePath}]` : responseText;
    const lines = [
      header,
      `Response file: ${job.responsePath}`,
      ...(job.chatUrl ? [`Conversation URL: ${job.chatUrl}`] : []),
      ...(job.artifacts.length > 0
        ? [
            `Artifacts (${job.artifacts.length}):`,
            ...job.artifacts.map((a) => `- ${a.name} (${formatBytes(a.bytes)}): ${a.path}`),
          ]
        : []),
      ...(job.artifactWarnings?.length ? [`Warnings: ${job.artifactWarnings.join("; ")}`] : []),
      "",
      preview || "(empty response)",
    ];
    return lines.join("\n");
  }

  const tail = readLogTail(job.workerLogPath, 10);
  return [
    header,
    ...(job.error ? [`Error: ${job.error}`] : []),
    `Worker log: ${job.workerLogPath}`,
    ...(tail ? ["", "Log tail:", tail] : []),
  ].join("\n");
}

const MAX_ARCHIVE_BYTES_PER_SLOT = Math.max(...ORACLE_PROVIDERS.map((provider) => getProviderSpec(provider).maxArchiveBytes));

async function checkQueueAdmission(
  config: OracleConfig,
  createsArchive: boolean,
  incomingArchiveBytes = 0,
): Promise<{ code: "queue_full" | "storage_full"; message: string } | undefined> {
  const maxQueuedJobs = Math.max(1, config.browser.maxConcurrentJobs);
  const maxRetainedBytes = maxQueuedJobs * MAX_ARCHIVE_BYTES_PER_SLOT;
  const allJobs = listJobs({ includeAllProjects: true });

  let queuedCount = 0;
  let retainedBytes = 0;
  for (const job of allJobs) {
    if (isTerminalStatus(job.status) || !await isJobWorkerAlive(job)) continue;
    if (job.status === "queued") queuedCount += 1;
    if (job.archivePath && !job.archiveDeletedAfterUpload && typeof job.archiveBytes === "number") {
      retainedBytes += job.archiveBytes;
    }
  }

  if (queuedCount >= maxQueuedJobs) {
    return {
      code: "queue_full",
      message: `Oracle queue is full (${queuedCount}/${maxQueuedJobs} queued jobs waiting). Wait for active jobs to finish or cancel one before submitting.`,
    };
  }
  if (createsArchive && retainedBytes + incomingArchiveBytes > maxRetainedBytes) {
    return {
      code: "storage_full",
      message: `Oracle queued archive storage limit reached (${formatBytes(retainedBytes + incomingArchiveBytes)} > ${formatBytes(maxRetainedBytes)}). Wait for active uploads to complete before submitting.`,
    };
  }
  return undefined;
}

function formatStatusReport(cwd: string, jobs: OracleJob[], config: OracleConfig): string {
  const lines: string[] = ["Oracle status:"];
  const authSummary = ORACLE_PROVIDERS.map((provider) => {
    const ready = hasProviderAuthState(provider);
    const meta = readProviderAuthMeta(provider);
    const detail = ready ? (meta?.accountHint ? `signed in (${meta.accountHint})` : "signed in") : "not signed in";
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

async function markTerminalJobRead(job: OracleJob, readerSessionId: string | undefined): Promise<void> {
  // Only the submitting session's automatic wake turn should be suppressed.
  if (readerSessionId && job.sessionId === readerSessionId) {
    await claimJobNotification(getJobDir(job.id)).catch(() => undefined);
  }
}

export default function oracleExtension(pi: ExtensionAPI): void {
  let watcher: JobWatcher | undefined;
  let activeCtx: ExtensionContext | undefined;

  const updateFooterStatus = (activeCount: number) => {
    if (!activeCtx?.hasUI) return;
    if (activeCount > 0) {
      activeCtx.ui.setStatus("oracle", activeCtx.ui.theme.fg("accent", `oracle: ${activeCount} active`));
    } else {
      activeCtx.ui.setStatus("oracle", undefined);
    }
  };

  const resetWatcher = async (ctx: ExtensionContext) => {
    watcher?.dispose();
    activeCtx = ctx;
    const sessionId = ctx.sessionManager.getSessionId();
    watcher = new JobWatcher({
      sessionId,
      cwd: ctx.cwd,
      onActiveCountChange: (count) => updateFooterStatus(count),
      onJobTerminal: async (job) => {
        pi.sendMessage(
          {
            customType: "oracle-job-wakeup",
            content: formatWakeupContent(job),
            display: false,
            details: {
              jobId: job.id,
              provider: job.provider,
              status: job.status,
              responsePath: job.responsePath,
              chatUrl: job.chatUrl,
              artifactCount: job.artifacts.length,
            },
          },
          { triggerTurn: true, deliverAs: "followUp" },
        );
      },
      onError: () => {
        // Never allow background watcher failures to crash the host session.
      },
    });
    await watcher.syncSessionJobs();
  };

  pi.on("session_start", async (_event, ctx) => {
    const config = getConfig(ctx);
    void pruneExpiredJobs(config).catch(() => undefined);
    await resetWatcher(ctx);
  });

  pi.on("session_shutdown", () => {
    watcher?.dispose();
    watcher = undefined;
    updateFooterStatus(0);
    activeCtx = undefined;
  });

  // Fallback when prompt templates are disabled (--expand-prompt-templates=false).
  // Strictly scoped to direct user messages so custom wake-ups are never misinterpreted.
  pi.on("before_agent_start", (event) => {
    if (event.messageType !== "user") return undefined;
    const raw = event.prompt?.trim() ?? "";
    const match = raw.match(/^\/(oracle-followup|oracle)(?:\s+([\s\S]+))?$/);
    if (!match) return undefined;
    const command = match[1]!;
    const request = (match[2] ?? "").trim();
    const guidance =
      command === "oracle-followup"
        ? `User invoked /oracle-followup directly with arguments: ${request || "(none)"}. Parse <job-id> <request>, call oracle_preflight with followUpJobId, then dispatch with oracle_submit.`
        : `User invoked /oracle directly with request: ${request || "(none)"}. Call oracle_preflight first, gather concise project context, then dispatch with oracle_submit.`;
    return {
      message: {
        customType: "oracle-dispatch-request",
        content: guidance,
        display: false,
      },
    };
  });

  pi.registerMessageRenderer("oracle-command-output", (message, _options, theme) => {
    const text = typeof message.content === "string" ? message.content : JSON.stringify(message.content);
    return new Text(theme.fg("text", text), 0, 0);
  });

  // ---- Tools ----

  pi.registerTool({
    name: "oracle_preflight",
    label: "Oracle Preflight",
    description: "Check Oracle authentication, provider defaults, and follow-up readiness before gathering files or submitting a job.",
    parameters: Type.Object({
      provider: Type.Optional(StringEnum([...ORACLE_PROVIDERS], { description: "Provider to check (chatgpt or grok)." })),
      followUpJobId: Type.Optional(Type.String({ description: "Existing Oracle job ID (or prefix) to continue." })),
      chatGptConversationId: Type.Optional(
        Type.String({ description: "Existing browser-created ChatGPT conversation ID or https://chatgpt.com/c/... URL." }),
      ),
    }, { additionalProperties: false }),
    outputSchema: PREFLIGHT_OUTPUT,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const config = getConfig(ctx);
      let provider: OracleProvider;
      let followUpJob: OracleJob | undefined;

      if (typeof params.provider === "string" && params.provider.trim().toLowerCase() === "grok" && params.chatGptConversationId) {
        const payload = {
          ready: false,
          blocker: "A ChatGPT conversation ID requires ChatGPT as the provider.",
          nextStep: "Select ChatGPT or omit the conversation ID.",
        };
        return {
          content: [{ type: "text", text: `${payload.blocker} ${payload.nextStep}` }],
          details: payload,
          structuredContent: payload,
          isError: true,
        };
      }

      if (params.followUpJobId) {
        const lookup = resolveJobByIdOrPrefix(params.followUpJobId, { cwd: ctx.cwd });
        if ("error" in lookup) {
          const { error } = lookup;
          const ambiguous = error.code === "ambiguous_job_id";
          const payload = {
            ready: false,
            blocker: ambiguous ? error.message : `Prior Oracle job "${params.followUpJobId}" was not found in this project.`,
            nextStep: ambiguous ? "Use a longer prefix or a full job ID." : "Run /oracle-status to find a valid job ID.",
            ...(ambiguous ? { code: error.code, candidateJobIds: error.candidateJobIds } : {}),
          };
          return {
            content: [{ type: "text", text: `${payload.blocker} ${payload.nextStep}` }],
            details: payload,
            structuredContent: payload,
            isError: true,
          };
        }
        followUpJob = lookup.job;
        if (!followUpJob.chatUrl) {
          const payload = {
            ready: false,
            provider: followUpJob.provider,
            blocker: `Prior job ${followUpJob.id.slice(0, 8)} has no saved provider conversation URL yet.`,
            nextStep: "Wait for it to finish or start a fresh /oracle job.",
          };
          return {
            content: [{ type: "text", text: `${payload.blocker} ${payload.nextStep}` }],
            details: payload,
            structuredContent: payload,
            isError: true,
          };
        }
        if (params.provider && normalizeProvider(params.provider) !== followUpJob.provider) {
          const payload = {
            ready: false,
            provider: followUpJob.provider,
            blocker: `Cannot switch provider on follow-up: job ${followUpJob.id.slice(0, 8)} belongs to ${followUpJob.provider}.`,
            nextStep: "Omit provider or start a new /oracle job for the other provider.",
          };
          return {
            content: [{ type: "text", text: `${payload.blocker} ${payload.nextStep}` }],
            details: payload,
            structuredContent: payload,
            isError: true,
          };
        }
        provider = followUpJob.provider;
      } else if (params.chatGptConversationId) {
        const parsedTarget = parseChatGptConversationTarget(params.chatGptConversationId);
        if (!parsedTarget) {
          const payload = {
            ready: false,
            provider: "chatgpt",
            blocker: `Invalid ChatGPT conversation ID or URL: "${params.chatGptConversationId.trim()}". Must be a conversation ID or an https://chatgpt.com/c/<id> URL.`,
            nextStep: "Pass a valid ChatGPT conversation ID or https://chatgpt.com/c/<id> URL.",
          };
          return {
            content: [{ type: "text", text: `${payload.blocker} ${payload.nextStep}` }],
            details: payload,
            structuredContent: payload,
            isError: true,
          };
        }
        provider = "chatgpt";
      } else {
        provider = normalizeProvider(params.provider, config.defaults.provider);
      }

      const spec = getProviderSpec(provider);
      const authenticated = hasProviderAuthState(provider);
      const meta = readProviderAuthMeta(provider);
      const browserCmd = resolveAgentBrowserCommand();

      const ready = authenticated;
      const blocker = authenticated
        ? undefined
        : `No saved ${spec.label} authentication found.`;
      const nextStep = authenticated ? undefined : `Run /oracle-auth ${provider} to sign in.`;

      const payload = toJsonObject({
        ready,
        provider,
        defaultTier: provider === "chatgpt" ? config.defaults.chatgptTier : undefined,
        defaultMode: provider === "grok" ? config.defaults.grokMode : undefined,
        authenticated,
        accountHint: meta?.accountHint,
        authenticatedAt: meta?.authenticatedAt,
        archiveFormat: spec.archiveFormat,
        maxArchiveBytes: spec.maxArchiveBytes,
        browserSource: browserCmd.source,
        followUpJobId: followUpJob?.id,
        chatUrl: followUpJob?.chatUrl,
        ...(blocker ? { blocker, nextStep } : {}),
      });

      const text = ready
        ? `Oracle preflight ready (${provider}, ${spec.archiveFormat}, max ${formatBytes(spec.maxArchiveBytes)}${meta?.accountHint ? `, ${meta.accountHint}` : ""}).`
        : `Oracle preflight blocked: ${blocker} ${nextStep}`;

      return {
        content: [{ type: "text", text }],
        details: payload,
        structuredContent: payload,
      };
    },
    renderCall(args, theme) {
      const target = args.followUpJobId
        ? `follow-up ${args.followUpJobId.slice(0, 8)}`
        : typeof args.provider === "string"
          ? args.provider
          : "default";
      return new Text(theme.fg("toolTitle", "oracle_preflight ") + theme.fg("muted", target), 0, 0);
    },
    renderResult(result, _options, theme) {
      const d = result.details as { ready?: boolean; provider?: string; blocker?: string; accountHint?: string } | undefined;
      if (d?.ready) {
        return new Text(
          theme.fg("success", "✓ Ready ") + theme.fg("text", `${d.provider ?? ""}${d.accountHint ? ` (${d.accountHint})` : ""}`),
          0,
          0,
        );
      }
      return new Text(theme.fg("error", "✗ Not ready: ") + theme.fg("muted", d?.blocker ?? "check details"), 0, 0);
    },
  });

  pi.registerTool({
    name: "oracle_submit",
    label: "Oracle Submit",
    description:
      "Archive project context (optional on same-thread follow-ups) and dispatch an async ChatGPT or Grok web oracle job. Completion wakes the session automatically.",
    parameters: Type.Object({
      prompt: Type.String({ description: "Complete prompt for the web oracle." }),
      files: Type.Optional(
        Type.Array(Type.String(), {
          description: 'Project-relative files or directories to archive (e.g. ["."], ["src", "package.json"]). Optional on follow-ups.',
        }),
      ),
      provider: Type.Optional(StringEnum([...ORACLE_PROVIDERS], { description: "Provider: chatgpt or grok." })),
      tier: Type.Optional(
        StringEnum([...CHATGPT_TIERS], {
          description: "ChatGPT power tier: instant, medium, high, extra_high, or pro.",
        }),
      ),
      mode: Type.Optional(
        StringEnum([...GROK_MODES], {
          description: "Grok mode: auto, fast, expert, build, or heavy.",
        }),
      ),
      followUpJobId: Type.Optional(Type.String({ description: "Prior Oracle job ID (or prefix) to continue in the same thread." })),
      chatGptConversationId: Type.Optional(
        Type.String({ description: "Existing ChatGPT conversation ID or https://chatgpt.com/c/... URL to continue." }),
      ),
    }, { additionalProperties: false }),
    outputSchema: SUBMIT_OUTPUT,
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const abortedResponse = () => {
        const err = { code: "aborted", message: "Oracle job submission aborted before dispatch." };
        return { content: [{ type: "text" as const, text: err.message }], details: err, structuredContent: err, isError: true as const };
      };
      if (signal?.aborted) return abortedResponse();

      const config = getConfig(ctx);
      const prompt = params.prompt.trim();
      if (!prompt) {
        const err = { code: "empty_prompt", message: "Prompt must not be empty." };
        return { content: [{ type: "text", text: err.message }], details: err, structuredContent: err, isError: true };
      }

      let provider: OracleProvider;
      let followUpToJobId: string | undefined;
      let chatUrl: string | undefined;
      let conversationId: string | undefined;

      if (typeof params.provider === "string" && params.provider.trim().toLowerCase() === "grok" && params.chatGptConversationId) {
        const err = { code: "provider_mismatch", message: "A ChatGPT conversation ID requires ChatGPT as the provider." };
        return { content: [{ type: "text", text: err.message }], details: err, structuredContent: err, isError: true };
      }

      if (params.followUpJobId) {
        const lookup = resolveJobByIdOrPrefix(params.followUpJobId, { cwd: ctx.cwd });
        if ("error" in lookup) {
          return jobLookupFailure(
            lookup.error.code === "job_not_found"
              ? { ...lookup.error, message: `Prior Oracle job "${params.followUpJobId}" not found in this project.` }
              : lookup.error,
          );
        }
        const prior = lookup.job;
        if (!prior.chatUrl) {
          const err = {
            code: "missing_chat_url",
            message: `Prior job ${prior.id.slice(0, 8)} has no conversation URL yet (status: ${prior.status}).`,
          };
          return { content: [{ type: "text", text: err.message }], details: err, structuredContent: err, isError: true };
        }
        if (params.provider && normalizeProvider(params.provider) !== prior.provider) {
          const err = {
            code: "provider_mismatch",
            message: `Cannot switch providers on follow-up: job ${prior.id.slice(0, 8)} used ${prior.provider}.`,
          };
          return { content: [{ type: "text", text: err.message }], details: err, structuredContent: err, isError: true };
        }
        provider = prior.provider;
        followUpToJobId = prior.id;
        chatUrl = prior.chatUrl;
        conversationId = prior.conversationId;
      } else if (params.chatGptConversationId) {
        provider = "chatgpt";
        const raw = params.chatGptConversationId.trim();
        const parsed = parseChatGptConversationTarget(raw);
        if (!parsed) {
          const err = {
            code: "invalid_conversation_id",
            message: `Invalid ChatGPT conversation ID or URL: "${raw}". Must be a conversation ID or an https://chatgpt.com/c/<id> URL.`,
          };
          return { content: [{ type: "text", text: err.message }], details: err, structuredContent: err, isError: true };
        }
        chatUrl = parsed.chatUrl;
        conversationId = parsed.conversationId;
      } else {
        provider = normalizeProvider(params.provider, config.defaults.provider);
      }

      if (provider === "chatgpt" && params.mode !== undefined) {
        const err = { code: "provider_mismatch", message: "Grok mode can only be used with the Grok provider. For ChatGPT, use tier." };
        return { content: [{ type: "text", text: err.message }], details: err, structuredContent: err, isError: true };
      }
      if (provider === "grok" && params.tier !== undefined) {
        const err = { code: "provider_mismatch", message: "ChatGPT tier can only be used with the ChatGPT provider. For Grok, use mode." };
        return { content: [{ type: "text", text: err.message }], details: err, structuredContent: err, isError: true };
      }

      const spec = getProviderSpec(provider);
      if (!hasProviderAuthState(provider)) {
        const err = {
          code: "auth_required",
          provider,
          message: `Not signed in to ${spec.label}. Run /oracle-auth ${provider} first.`,
        };
        return { content: [{ type: "text", text: err.message }], details: err, structuredContent: err, isError: true };
      }

      let tier: ChatGptTier | undefined;
      let mode: GrokMode | undefined;
      try {
        if (provider === "chatgpt") {
          tier = normalizeChatGptTier(params.tier, config.defaults.chatgptTier);
        } else {
          mode = normalizeGrokMode(params.mode, config.defaults.grokMode);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const err = { code: "invalid_model", message };
        return { content: [{ type: "text", text: message }], details: err, structuredContent: err, isError: true };
      }

      const jobId = randomUUID();
      const jobDir = getJobDir(jobId);

      let archivePath: string | undefined;
      let archiveSha256: string | undefined;
      let archiveBytes: number | undefined;
      let archiveFileCount: number | undefined;

      const requestedFiles = params.files?.filter((f) => f.trim().length > 0) ?? [];
      const isFollowUp = Boolean(followUpToJobId || chatUrl);
      if (!isFollowUp && requestedFiles.length === 0) {
        const err = {
          code: "files_required",
          message:
            'Fresh Oracle jobs require at least one path in `files` (for example `["."]` or specific project files). Only same-thread follow-ups may omit `files`.',
        };
        return { content: [{ type: "text", text: err.message }], details: err, structuredContent: err, isError: true };
      }

      const preAdmission = await checkQueueAdmission(config, requestedFiles.length > 0, 0);
      if (preAdmission) {
        return {
          content: [{ type: "text", text: preAdmission.message }],
          details: preAdmission,
          structuredContent: preAdmission,
          isError: true,
        };
      }

      if (requestedFiles.length > 0) {
        onUpdate?.({
          content: [{ type: "text", text: `Building ${spec.archiveFormat} context archive...` }],
          details: { phase: "archiving", provider },
        });
        try {
          const outPath = join(jobDir, archiveFilenameForJob(jobId, spec.archiveFormat));
          const archive = await createContextArchive({
            cwd: ctx.cwd,
            files: requestedFiles,
            format: spec.archiveFormat,
            maxBytes: spec.maxArchiveBytes,
            outputPath: outPath,
            signal,
          });
          archivePath = archive.archivePath;
          archiveSha256 = archive.sha256;
          archiveBytes = archive.bytes;
          archiveFileCount = archive.fileCount;
        } catch (error) {
          await rm(jobDir, { recursive: true, force: true }).catch(() => undefined);
          if (signal?.aborted) {
            return abortedResponse();
          }
          if (error instanceof OracleArchiveTooLargeError) {
            const payload = toJsonObject({
              code: error.code,
              message: error.message,
              archiveBytes: error.archiveBytes,
              maxBytes: error.maxBytes,
              fileCount: error.fileCount,
              topDirectories: error.topDirectories,
            });
            return {
              content: [{ type: "text", text: error.message }],
              details: payload,
              structuredContent: payload,
              isError: true,
            };
          }
          const message = error instanceof Error ? error.message : String(error);
          const payload = { code: "archive_failed", message };
          return { content: [{ type: "text", text: message }], details: payload, structuredContent: payload, isError: true };
        }
      }

      if (signal?.aborted) {
        await rm(jobDir, { recursive: true, force: true }).catch(() => undefined);
        return abortedResponse();
      }

      const postAdmission = await checkQueueAdmission(config, requestedFiles.length > 0, archiveBytes ?? 0);
      if (postAdmission) {
        await rm(jobDir, { recursive: true, force: true }).catch(() => undefined);
        return {
          content: [{ type: "text", text: postAdmission.message }],
          details: postAdmission,
          structuredContent: postAdmission,
          isError: true,
        };
      }

      let job: OracleJob;
      let spawned: Awaited<ReturnType<typeof spawnDetachedWorker>>;
      try {
        ({ job } = await createJobRecord({
          id: jobId,
          provider,
          tier,
          mode,
          cwd: ctx.cwd,
          sessionId: ctx.sessionManager.getSessionId(),
          sessionFile: ctx.sessionManager.getSessionFile(),
          prompt,
          archivePath,
          archiveSha256,
          archiveBytes,
          archiveFileCount,
          followUpToJobId,
          chatUrl,
          conversationId,
          config,
        }));
        if (signal?.aborted) {
          await rm(jobDir, { recursive: true, force: true }).catch(() => undefined);
          return abortedResponse();
        }
        spawned = await spawnDetachedWorker(resolveWorkerScriptPath(), jobDir, { signal });
      } catch (error) {
        await rm(jobDir, { recursive: true, force: true }).catch(() => undefined);
        if (signal?.aborted) {
          return abortedResponse();
        }
        const err = {
          code: "dispatch_failed",
          message: `Could not dispatch Oracle worker: ${error instanceof Error ? error.message : String(error)}`,
        };
        return { content: [{ type: "text", text: err.message }], details: err, structuredContent: err, isError: true };
      }

      watcher?.track(job.id);

      const payload = toJsonObject({
        jobId: job.id,
        provider,
        tier,
        mode,
        status: job.status,
        workerPid: spawned.pid,
        responsePath: job.responsePath,
        artifactsDir: job.artifactsDir,
        archiveBytes,
        archiveFileCount,
        followUpToJobId,
        chatUrl,
      });

      const archiveNote = archiveBytes !== undefined ? ` (${archiveFileCount} files, ${formatBytes(archiveBytes)})` : "";
      const text = [
        `Dispatched Oracle job ${job.id} (${modelLabel(job)})${archiveNote}.`,
        `Response path: ${job.responsePath}`,
        "This session will wake automatically when the job finishes.",
      ].join("\n");

      return {
        content: [{ type: "text", text }],
        details: payload,
        structuredContent: payload,
      };
    },
    renderCall(args, theme) {
      const target = typeof args.provider === "string" ? args.provider : "default";
      const model = args.tier ?? args.mode ?? "";
      const scope = args.files?.length ? ` [${args.files.slice(0, 3).join(", ")}${args.files.length > 3 ? ", …" : ""}]` : "";
      return new Text(
        theme.fg("toolTitle", "oracle_submit ") +
          theme.fg("accent", model ? `${target}/${model}` : target) +
          theme.fg("muted", scope),
        0,
        0,
      );
    },
    renderResult(result, { expanded }, theme) {
      const d = result.details as {
        jobId?: string;
        provider?: string;
        tier?: string;
        mode?: string;
        archiveBytes?: number;
        archiveFileCount?: number;
        responsePath?: string;
        message?: string;
      } | undefined;
      if (result.isError || !d?.jobId) {
        return new Text(theme.fg("error", `✗ ${d?.message ?? "Oracle submit failed"}`), 0, 0);
      }
      const head =
        theme.fg("success", "✓ Dispatched ") +
        theme.fg("accent", d.jobId.slice(0, 8)) +
        theme.fg("muted", ` (${d.provider}/${d.tier ?? d.mode ?? "default"})`);
      if (!expanded) return new Text(head, 0, 0);
      const lines = [head];
      if (d.archiveBytes !== undefined) {
        lines.push(theme.fg("dim", `  archive: ${d.archiveFileCount ?? 0} files (${formatBytes(d.archiveBytes)})`));
      }
      if (d.responsePath) lines.push(theme.fg("dim", `  response: ${d.responsePath}`));
      return new Text(lines.join("\n"), 0, 0);
    },
  });

  pi.registerTool({
    name: "oracle_status",
    label: "Oracle Status",
    description: "Inspect the status of recent jobs in this project (default 20, maximum 100), or a single job by ID/prefix.",
    parameters: Type.Object({
      jobId: Type.Optional(Type.String({ description: "Optional job ID or unambiguous prefix." })),
      includeAllProjects: Type.Optional(Type.Boolean({ description: "Include jobs from other projects." })),
      limit: Type.Optional(Type.Number({ description: "Maximum jobs to return (default 20)." })),
    }, { additionalProperties: false }),
    outputSchema: STATUS_OUTPUT,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const config = getConfig(ctx);
      if (params.jobId) {
        const lookup = resolveJobByIdOrPrefix(params.jobId, {
          cwd: ctx.cwd,
          includeAllProjects: params.includeAllProjects,
        });
        if ("error" in lookup) return jobLookupFailure(lookup.error);
        const job = await reconcileDeadWorker(lookup.job);
        const payload = toJsonObject({
          jobId: job.id,
          provider: job.provider,
          tier: job.tier,
          mode: job.mode,
          status: job.status,
          phase: job.phase,
          chatUrl: job.chatUrl,
          responsePath: job.responsePath,
          artifactCount: job.artifacts.length,
          error: job.error,
        });
        return { content: [{ type: "text", text: formatJobSummaryLine(job) }], details: payload, structuredContent: payload };
      }

      const rawJobs = listJobs({ cwd: ctx.cwd, includeAllProjects: params.includeAllProjects });
      const limit = Math.max(1, Math.min(100, Math.floor(params.limit ?? 20)));
      const jobs: OracleJob[] = [];
      for (const job of rawJobs.slice(0, limit)) {
        jobs.push(await reconcileDeadWorker(job));
      }
      const payload = toJsonObject({
        jobs: jobs.map((j) => toJsonObject({
          jobId: j.id,
          provider: j.provider,
          tier: j.tier,
          mode: j.mode,
          status: j.status,
          phase: j.phase,
          chatUrl: j.chatUrl,
          artifactCount: j.artifacts.length,
          error: j.error,
        })),
      });
      return {
        content: [{ type: "text", text: formatStatusReport(ctx.cwd, jobs, config) }],
        details: payload,
        structuredContent: payload,
      };
    },
  });

  pi.registerTool({
    name: "oracle_read",
    label: "Oracle Read",
    description: "Read the saved response, conversation URL, and downloaded artifacts for an Oracle job.",
    parameters: Type.Object({
      jobId: Type.String({ description: "Job ID or unambiguous prefix." }),
    }, { additionalProperties: false }),
    outputSchema: READ_OUTPUT,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const lookup = resolveJobByIdOrPrefix(params.jobId, { cwd: ctx.cwd });
      if ("error" in lookup) return jobLookupFailure(lookup.error);
      const job = await reconcileDeadWorker(lookup.job);
      if (!isTerminalStatus(job.status)) {
        const payload = toJsonObject({ jobId: job.id, status: job.status, phase: job.phase, chatUrl: job.chatUrl });
        return {
          content: [{ type: "text", text: `Job ${job.id} (${modelLabel(job)}) is still ${job.status} (${job.phase}).` }],
          details: payload,
          structuredContent: payload,
        };
      }
      await markTerminalJobRead(job, ctx.sessionManager.getSessionId());
      if (job.status !== "complete") {
        const tail = readLogTail(job.workerLogPath);
        const payload = toJsonObject({ jobId: job.id, status: job.status, error: job.error, workerLogPath: job.workerLogPath });
        const text = [`Job ${job.id} ended with status: ${job.status}.`, ...(job.error ? [`Error: ${job.error}`] : []), ...(tail ? ["", tail] : [])].join("\n");
        return { content: [{ type: "text", text }], details: payload, structuredContent: payload, isError: true };
      }

      const response = existsSync(job.responsePath) ? readFileSync(job.responsePath, "utf8").trim() : "";
      const preview = truncateHead(response);
      const suffixBytes = Buffer.byteLength(truncateLine("ab", 1).text.slice(1), "utf8");
      const responseText = preview.firstLineExceedsLimit
        ? truncateLine(
            response,
            new TextEncoder().encodeInto(response, new Uint8Array(DEFAULT_MAX_BYTES - suffixBytes)).read,
          ).text
        : preview.content;
      const payload = toJsonObject({
        jobId: job.id,
        provider: job.provider,
        tier: job.tier,
        mode: job.mode,
        status: job.status,
        chatUrl: job.chatUrl,
        responsePath: job.responsePath,
        artifacts: job.artifacts,
        artifactWarnings: job.artifactWarnings,
        responseText,
        responseTruncated: preview.truncated,
      });
      const text = [
        `Oracle job ${job.id} (${modelLabel(job)})`,
        ...(job.chatUrl ? [`Conversation: ${job.chatUrl}`] : []),
        ...(job.artifacts.length > 0
          ? [`Artifacts:`, ...job.artifacts.map((a) => `- ${a.name} (${formatBytes(a.bytes)}): ${a.path}`)]
          : []),
        "",
        responseText || "(empty response)",
        ...(preview.truncated ? [`[Response truncated. Read the full response at ${job.responsePath}.]`] : []),
      ].join("\n");
      return { content: [{ type: "text", text }], details: payload, structuredContent: payload };
    },
  });

  pi.registerTool({
    name: "oracle_cancel",
    label: "Oracle Cancel",
    description: "Cancel an active Oracle job and stop its detached worker process.",
    parameters: Type.Object({
      jobId: Type.String({ description: "Job ID or unambiguous prefix." }),
    }, { additionalProperties: false }),
    outputSchema: CANCEL_OUTPUT,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const lookup = resolveJobByIdOrPrefix(params.jobId, { cwd: ctx.cwd });
      if ("error" in lookup) return jobLookupFailure(lookup.error);
      const current = await reconcileDeadWorker(lookup.job);
      if (isTerminalStatus(current.status)) {
        const payload = toJsonObject({
          jobId: current.id,
          status: current.status,
          cancelled: false,
          completedAt: current.completedAt,
        });
        return {
          content: [{ type: "text", text: `Oracle job ${current.id} is not cancellable (already ${current.status}).` }],
          details: payload,
          structuredContent: payload,
        };
      }
      const cancelled = await cancelJob(lookup.job.id);
      const payload = toJsonObject({
        jobId: cancelled.id,
        status: cancelled.status,
        cancelled: true,
        completedAt: cancelled.completedAt,
      });
      return {
        content: [{ type: "text", text: `Cancelled Oracle job ${cancelled.id} (status: ${cancelled.status}).` }],
        details: payload,
        structuredContent: payload,
      };
    },
  });

  // ---- Slash Commands ----

  const emitCommandOutput = (text: string) => {
    pi.sendMessage({ customType: "oracle-command-output", content: text, display: true }, { triggerTurn: false });
  };

  const resolveCommandJob = (needle: string, cwd: string): OracleJob | undefined => {
    try {
      const lookup = resolveJobByIdOrPrefix(needle, { cwd });
      if ("job" in lookup) return lookup.job;
      emitCommandOutput(lookup.error.message);
    } catch (error) {
      emitCommandOutput(error instanceof Error ? error.message : String(error));
    }
    return undefined;
  };

  pi.registerCommand("oracle-auth", {
    description: "Authenticate ChatGPT or Grok in an isolated browser window (/oracle-auth [chatgpt|grok])",
    getArgumentCompletions: (prefix) => fuzzyMatchOptions(prefix, AUTH_COMPLETIONS),
    async handler(args, ctx) {
      const config = getConfig(ctx);
      const arg = args.trim();
      let provider: OracleProvider;
      try {
        provider = normalizeProvider(arg || undefined, config.defaults.provider);
      } catch (error) {
        emitCommandOutput(error instanceof Error ? error.message : String(error));
        return;
      }

      try {
        const result = await authenticateProvider(provider, config, {
          onStatus: (msg) => {
            if (ctx.hasUI) ctx.ui.setStatus("oracle-auth", ctx.ui.theme.fg("accent", msg));
          },
        });
        emitCommandOutput(
          `Authenticated ${getProviderSpec(provider).label}${result.accountHint ? ` (${result.accountHint})` : ""}. Saved session state to ${result.statePath}.`,
        );
      } catch (error) {
        emitCommandOutput(`Oracle auth failed: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        if (ctx.hasUI) ctx.ui.setStatus("oracle-auth", undefined);
      }
    },
  });

  pi.registerCommand("oracle-status", {
    description: "Show Oracle provider authentication and recent jobs (/oracle-status [job-id|--all])",
    async handler(args, ctx) {
      const config = getConfig(ctx);
      const trimmed = args.trim();
      if (trimmed && trimmed !== "--all") {
        const found = resolveCommandJob(trimmed, ctx.cwd);
        if (!found) return;
        const job = await reconcileDeadWorker(found);
        emitCommandOutput(formatJobSummaryLine(job));
        return;
      }

      const raw = listJobs({ cwd: ctx.cwd, includeAllProjects: trimmed === "--all" });
      const jobs: OracleJob[] = [];
      for (const job of raw.slice(0, 20)) {
        jobs.push(await reconcileDeadWorker(job));
      }
      emitCommandOutput(formatStatusReport(ctx.cwd, jobs, config));
    },
  });

  pi.registerCommand("oracle-read", {
    description: "Read a completed Oracle job response (/oracle-read <job-id>)",
    async handler(args, ctx) {
      const needle = args.trim();
      if (!needle) {
        emitCommandOutput("Usage: /oracle-read <job-id>");
        return;
      }
      const found = resolveCommandJob(needle, ctx.cwd);
      if (!found) return;
      const job = await reconcileDeadWorker(found);
      if (!isTerminalStatus(job.status)) {
        emitCommandOutput(`Job ${job.id} (${modelLabel(job)}) is still ${job.status} (${job.phase}).`);
        return;
      }
      await markTerminalJobRead(job, ctx.sessionManager.getSessionId());
      if (job.status !== "complete") {
        const tail = readLogTail(job.workerLogPath);
        emitCommandOutput(
          [`Job ${job.id} ended with status: ${job.status}.`, ...(job.error ? [`Error: ${job.error}`] : []), ...(tail ? ["", tail] : [])].join("\n"),
        );
        return;
      }
      const responseText = existsSync(job.responsePath) ? readFileSync(job.responsePath, "utf8").trim() : "";
      emitCommandOutput(
        [
          `Oracle job ${job.id} (${modelLabel(job)})`,
          ...(job.chatUrl ? [`Conversation: ${job.chatUrl}`] : []),
          ...(job.artifacts.length > 0
            ? [`Artifacts:`, ...job.artifacts.map((a) => `- ${a.name} (${formatBytes(a.bytes)}): ${a.path}`)]
            : []),
          "",
          responseText || "(empty response)",
        ].join("\n"),
      );
    },
  });

  pi.registerCommand("oracle-cancel", {
    description: "Cancel a running Oracle job (/oracle-cancel <job-id>)",
    async handler(args, ctx) {
      const needle = args.trim();
      if (!needle) {
        emitCommandOutput("Usage: /oracle-cancel <job-id>");
        return;
      }
      const found = resolveCommandJob(needle, ctx.cwd);
      if (!found) return;
      const current = await reconcileDeadWorker(found);
      if (isTerminalStatus(current.status)) {
        emitCommandOutput(`Oracle job ${current.id} is not cancellable (already ${current.status}).`);
        return;
      }
      const cancelled = await cancelJob(found.id);
      emitCommandOutput(`Cancelled Oracle job ${cancelled.id} (status: ${cancelled.status}).`);
    },
  });

  pi.registerCommand("oracle-clean", {
    description: "Remove finished Oracle job directories (/oracle-clean <job-id|all>)",
    getArgumentCompletions: (prefix) => fuzzyMatchOptions(prefix, CLEAN_COMPLETIONS),
    async handler(args, ctx) {
      const needle = args.trim();
      if (!needle) {
        emitCommandOutput("Usage: /oracle-clean <job-id|all>");
        return;
      }
      if (needle.toLowerCase() === "all") {
        const jobs = listJobs({ cwd: ctx.cwd });
        let removed = 0;
        let skipped = 0;
        for (const job of jobs) {
          const res = await cleanJobDir(job.id);
          if (res.removed) removed += 1;
          else skipped += 1;
        }
        emitCommandOutput(`Cleaned ${removed} finished Oracle job${removed === 1 ? "" : "s"}${skipped ? ` (${skipped} active skipped)` : ""}.`);
        return;
      }

      const found = resolveCommandJob(needle, ctx.cwd);
      if (!found) return;
      const res = await cleanJobDir(found.id);
      emitCommandOutput(res.removed ? `Removed Oracle job ${found.id}.` : (res.reason ?? "Could not remove job."));
    },
  });
}

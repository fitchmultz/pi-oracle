import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type, type Static } from "typebox";
import { PREFLIGHT_OUTPUT, SUBMIT_OUTPUT } from "./tool-output.ts";
import {
  archiveFilenameForJob,
  createContextArchive,
  OracleArchiveTooLargeError,
} from "./archive.ts";
import { hasProviderAuthState, readProviderAuthMeta } from "./auth.ts";
import { resolveAgentBrowserCommand } from "./browser.ts";
import {
  CHATGPT_TIERS,
  getProviderSpec,
  GROK_MODES,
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
  createJobRecord,
  getAdmissionLockPath,
  getJobDir,
  isJobWorkerAlive,
  isTerminalStatus,
  listJobs,
  releaseExclusiveProcessLock,
  resolveJobByIdOrPrefix,
  spawnDetachedWorker,
  tryAcquireExclusiveProcessLock,
  WorkerLaunchCancelledError,
  WorkerLaunchConflictError,
  type CreateJobInput,
  type OracleJob,
} from "./jobs.ts";
import {
  accountLabel,
  errorMessage,
  failure,
  formatBytes,
  hasText,
  modelLabel,
  reply,
  modelDetails,
  type ToolReply,
} from "./results.ts";

const BUNDLED_WORKER_SCRIPT_PATH = fileURLToPath(new URL("./worker.mjs", import.meta.url));
const SOURCE_WORKER_SCRIPT_PATH = fileURLToPath(new URL("./worker.ts", import.meta.url));
const ADMISSION_LOCK_RETRY_MS = 25;

export function resolveWorkerScriptPath(
  sourcePath = SOURCE_WORKER_SCRIPT_PATH,
  bundledPath = BUNDLED_WORKER_SCRIPT_PATH,
): string {
  const inNodeModules = /[/\\]node_modules[/\\]/.test(sourcePath);
  if (inNodeModules) {
    if (existsSync(bundledPath)) {
      return bundledPath;
    }
    throw new Error(
      `Missing bundled Oracle worker (${bundledPath}). Reinstall pi-oracle or run "npm run build:worker".`,
    );
  }
  return existsSync(sourcePath) ? sourcePath : bundledPath;
}

export function parseChatGptConversationTarget(
  rawInput: string,
): { chatUrl: string; conversationId: string } | undefined {
  const trimmed = rawInput.trim();
  if (trimmed === "") {
    return undefined;
  }
  if (/^[A-Za-z0-9_-]+$/.test(trimmed)) {
    return { conversationId: trimmed, chatUrl: `https://chatgpt.com/c/${trimmed}` };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:") {
    return undefined;
  }
  if (parsed.hostname.toLowerCase() !== "chatgpt.com") {
    return undefined;
  }
  const conversationId = parsed.pathname.match(/^\/c\/([A-Za-z0-9_-]+)\/?$/)?.[1];
  if (conversationId === undefined) {
    return undefined;
  }
  return { conversationId, chatUrl: `https://chatgpt.com/c/${conversationId}` };
}

function retainedArchiveBytes(job: OracleJob) {
  return hasText(job.archivePath) &&
    job.archiveDeletedAfterUpload !== true &&
    typeof job.archiveBytes === "number"
    ? job.archiveBytes
    : 0;
}

const MAX_ARCHIVE_BYTES_PER_SLOT = Math.max(
  ...ORACLE_PROVIDERS.map((provider) => getProviderSpec(provider).maxArchiveBytes),
);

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
    if (isTerminalStatus(job.status) || !(await isJobWorkerAlive(job))) {
      continue;
    }
    if (job.status === "queued") {
      queuedCount += 1;
    }
    retainedBytes += retainedArchiveBytes(job);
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

const preflightParams = Type.Object(
  {
    provider: Type.Optional(
      StringEnum([...ORACLE_PROVIDERS], {
        description: "Provider to check (chatgpt or grok).",
      }),
    ),
    followUpJobId: Type.Optional(
      Type.String({ description: "Existing Oracle job ID (or prefix) to continue." }),
    ),
    chatGptConversationId: Type.Optional(
      Type.String({
        description:
          "Existing browser-created ChatGPT conversation ID or https://chatgpt.com/c/... URL.",
      }),
    ),
  },
  { additionalProperties: false },
);

const submitParams = Type.Object(
  {
    prompt: Type.String({ description: "Complete prompt for the web oracle." }),
    files: Type.Optional(
      Type.Array(Type.String(), {
        description:
          'Project-relative files or directories to archive (e.g. ["."], ["src", "package.json"]). Optional on follow-ups.',
      }),
    ),
    provider: Type.Optional(
      StringEnum([...ORACLE_PROVIDERS], { description: "Provider: chatgpt or grok." }),
    ),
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
    followUpJobId: Type.Optional(
      Type.String({
        description: "Prior Oracle job ID (or prefix) to continue in the same thread.",
      }),
    ),
    chatGptConversationId: Type.Optional(
      Type.String({
        description:
          "Existing ChatGPT conversation ID or https://chatgpt.com/c/... URL to continue.",
      }),
    ),
  },
  { additionalProperties: false },
);
type SubmitParams = Static<typeof submitParams>;
type TargetParams = Static<typeof preflightParams>;
type Target = {
  provider: OracleProvider;
  prior?: { id: string; chatUrl: string; conversationId: string | undefined };
  conversation?: { chatUrl: string; conversationId: string };
};
type PreflightOutput = Static<typeof PREFLIGHT_OUTPUT>;
type SubmitOutput = Static<typeof SUBMIT_OUTPUT>;
type SubmittedJob = Extract<SubmitOutput, { jobId: string }>;
type TargetIssue = {
  preflight: Extract<PreflightOutput, { ready: false }>;
  submit: Extract<SubmitOutput, { message: string }>;
};

function followUpTarget(
  id: string,
  provider: OracleProvider | undefined,
  cwd: string,
): Target | TargetIssue {
  const lookup = resolveJobByIdOrPrefix(id, { cwd });
  if ("error" in lookup) {
    const { error } = lookup;
    if (error.code === "ambiguous_job_id") {
      return {
        preflight: {
          ready: false,
          blocker: error.message,
          nextStep: "Use a longer prefix or a full job ID.",
          code: error.code,
          candidateJobIds: error.candidateJobIds,
        },
        submit: error,
      };
    }
    return {
      preflight: {
        ready: false,
        blocker: `Prior Oracle job "${id}" was not found in this project.`,
        nextStep: "Run /oracle-status to find a valid job ID.",
      },
      submit: { ...error, message: `Prior Oracle job "${id}" not found in this project.` },
    };
  }
  const prior = lookup.job;
  const shortId = prior.id.slice(0, 8);
  if (!hasText(prior.chatUrl)) {
    return {
      preflight: {
        ready: false,
        provider: prior.provider,
        blocker: `Prior job ${shortId} has no saved provider conversation URL yet.`,
        nextStep: "Wait for it to finish or start a fresh /oracle job.",
      },
      submit: {
        code: "missing_chat_url",
        message: `Prior job ${shortId} has no conversation URL yet (status: ${prior.status}).`,
      },
    };
  }
  if (hasText(provider) && normalizeProvider(provider) !== prior.provider) {
    return {
      preflight: {
        ready: false,
        provider: prior.provider,
        blocker: `Cannot switch provider on follow-up: job ${shortId} belongs to ${prior.provider}.`,
        nextStep: "Omit provider or start a new /oracle job for the other provider.",
      },
      submit: {
        code: "provider_mismatch",
        message: `Cannot switch providers on follow-up: job ${shortId} used ${prior.provider}.`,
      },
    };
  }
  return {
    provider: prior.provider,
    prior: { id: prior.id, chatUrl: prior.chatUrl, conversationId: prior.conversationId },
  };
}

function resolveTarget(
  params: TargetParams,
  cwd: string,
  config: OracleConfig,
): Target | TargetIssue {
  const { provider, followUpJobId, chatGptConversationId } = params;
  if (hasText(followUpJobId) && hasText(chatGptConversationId)) {
    const message = "Specify either followUpJobId or chatGptConversationId, not both.";
    return {
      preflight: {
        ready: false,
        blocker: message,
        nextStep:
          "Use the Oracle job ID for a prior Oracle run, or the ChatGPT conversation ID for a browser conversation.",
      },
      submit: { code: "conflicting_follow_up_targets", message },
    };
  }
  if (
    typeof provider === "string" &&
    provider.trim().toLowerCase() === "grok" &&
    hasText(chatGptConversationId)
  ) {
    const message = "A ChatGPT conversation ID requires ChatGPT as the provider.";
    return {
      preflight: {
        ready: false,
        blocker: message,
        nextStep: "Select ChatGPT or omit the conversation ID.",
      },
      submit: { code: "provider_mismatch", message },
    };
  }
  if (hasText(followUpJobId)) {
    return followUpTarget(followUpJobId, provider, cwd);
  }
  if (!hasText(chatGptConversationId)) {
    return { provider: normalizeProvider(provider, config.defaults.provider) };
  }
  const conversation = parseChatGptConversationTarget(chatGptConversationId);
  if (conversation) {
    return { provider: "chatgpt", conversation };
  }
  const message = `Invalid ChatGPT conversation ID or URL: "${chatGptConversationId.trim()}". Must be a conversation ID or an https://chatgpt.com/c/<id> URL.`;
  return {
    preflight: {
      ready: false,
      provider: "chatgpt",
      blocker: message,
      nextStep: "Pass a valid ChatGPT conversation ID or https://chatgpt.com/c/<id> URL.",
    },
    submit: { code: "invalid_conversation_id", message },
  };
}

function preflightResult(
  { provider, prior }: Target,
  config: OracleConfig,
): ToolReply<PreflightOutput> {
  const spec = getProviderSpec(provider);
  const authenticated = hasProviderAuthState(provider);
  const { accountHint, authenticatedAt } = readProviderAuthMeta(provider) ?? {};
  const browserCmd = resolveAgentBrowserCommand();
  const blocker = `No saved ${spec.label} authentication found.`;
  const nextStep = `Run /oracle-auth ${provider} to sign in.`;
  const payload: Extract<PreflightOutput, { authenticated: boolean }> = {
    ready: authenticated,
    provider,
    ...(provider === "chatgpt"
      ? { defaultTier: config.defaults.chatgptTier }
      : { defaultMode: config.defaults.grokMode }),
    authenticated,
    ...(accountHint === undefined ? {} : { accountHint }),
    ...(authenticatedAt === undefined ? {} : { authenticatedAt }),
    archiveFormat: spec.archiveFormat,
    maxArchiveBytes: spec.maxArchiveBytes,
    browserSource: browserCmd.source,
    ...(prior === undefined ? {} : { followUpJobId: prior.id, chatUrl: prior.chatUrl }),
    ...(authenticated ? {} : { blocker, nextStep }),
  };
  const text = authenticated
    ? `Oracle preflight ready (${provider}, ${spec.archiveFormat}, max ${formatBytes(spec.maxArchiveBytes)}${hasText(accountHint) ? `, ${accountHint}` : ""}).`
    : `Oracle preflight blocked: ${blocker} ${nextStep}`;
  return reply(text, payload);
}

function resolveModel(params: SubmitParams, provider: OracleProvider, config: OracleConfig) {
  if (provider === "chatgpt" && params.mode !== undefined) {
    return failure({
      code: "provider_mismatch",
      message: "Grok mode can only be used with the Grok provider. For ChatGPT, use tier.",
    });
  }
  if (provider === "grok" && params.tier !== undefined) {
    return failure({
      code: "provider_mismatch",
      message: "ChatGPT tier can only be used with the ChatGPT provider. For Grok, use mode.",
    });
  }

  const spec = getProviderSpec(provider);
  if (!hasProviderAuthState(provider)) {
    return failure({
      code: "auth_required",
      provider,
      message: `Not signed in to ${spec.label}. Run /oracle-auth ${provider} first.`,
    });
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
    const message = errorMessage(error);
    return failure({ code: "invalid_model", message });
  }
  return { tier, mode, spec };
}

function prepareSubmission(params: SubmitParams, cwd: string, config: OracleConfig) {
  const prompt = params.prompt.trim();
  if (prompt === "") {
    return failure({ code: "empty_prompt", message: "Prompt must not be empty." });
  }
  const target = resolveTarget(params, cwd, config);
  if ("submit" in target) {
    return failure(target.submit);
  }
  const { provider, prior, conversation } = target;
  const model = resolveModel(params, provider, config);
  if ("content" in model) {
    return model;
  }
  const { tier, mode, spec } = model;
  const jobId = randomUUID();
  const jobDir = getJobDir(jobId);
  const requestedFiles = (params.files ?? []).filter((f) => f.trim().length > 0);
  const followUpToJobId = prior?.id;
  const { chatUrl, conversationId } = prior ?? conversation ?? {};
  if (!hasText(chatUrl) && requestedFiles.length === 0) {
    return failure({
      code: "files_required",
      message:
        'Fresh Oracle jobs require at least one path in `files` (for example `["."]` or specific project files). Only same-thread follow-ups may omit `files`.',
    });
  }
  const input: CreateJobInput = {
    id: jobId,
    provider,
    tier,
    mode,
    cwd,
    prompt,
    followUpToJobId,
    chatUrl,
    conversationId,
    config,
  };
  return { input, requestedFiles, jobId, jobDir, spec };
}

function abortedResponse() {
  return failure({ code: "aborted", message: "Oracle job submission aborted before dispatch." });
}

function isAborted(signal: AbortSignal | undefined) {
  return signal?.aborted === true;
}

function removeJobDir(jobDir: string) {
  return rm(jobDir, { recursive: true, force: true }).catch(() => undefined);
}

function archiveFailure(error: unknown, signal: AbortSignal | undefined) {
  if (isAborted(signal)) {
    return abortedResponse();
  }
  if (error instanceof OracleArchiveTooLargeError) {
    return failure({
      code: error.code,
      message: error.message,
      archiveBytes: error.archiveBytes,
      maxBytes: error.maxBytes,
      fileCount: error.fileCount,
      topDirectories: error.topDirectories.map((dir) => ({ ...dir })),
    });
  }
  return failure({ code: "archive_failed", message: errorMessage(error) });
}

async function acquireAdmissionLock(lockPath: string, signal: AbortSignal | undefined) {
  // Dead lock holders are reclaimed deterministically inside tryAcquireExclusiveProcessLock;
  // live contention waits cleanly until the lock clears or the caller aborts.
  while (true) {
    signal?.throwIfAborted();
    const result = await tryAcquireExclusiveProcessLock(lockPath);
    if (result.status === "acquired") {
      return result.lock;
    }
    if (result.status === "unreadable") {
      throw new Error(`Oracle submission lock ${result.path} is unreadable or malformed.`);
    }
    await sleep(ADMISSION_LOCK_RETRY_MS, undefined, { signal });
  }
}

async function dispatch(
  input: CreateJobInput,
  jobDir: string,
  ctx: ExtensionContext,
  signal: AbortSignal | undefined,
  track: (id: string) => void,
): Promise<ToolReply<SubmitOutput>> {
  let job: OracleJob | undefined;
  let spawned: Awaited<ReturnType<typeof spawnDetachedWorker>>;
  try {
    const lockPath = getAdmissionLockPath();
    let admission: Awaited<ReturnType<typeof checkQueueAdmission>>;
    const lock = await acquireAdmissionLock(lockPath, signal);
    try {
      signal?.throwIfAborted();
      admission = await checkQueueAdmission(
        input.config,
        input.archivePath !== undefined,
        input.archiveBytes,
      );
      if (!admission) {
        ({ job } = await createJobRecord({
          ...input,
          sessionId: ctx.sessionManager.getSessionId(),
          sessionFile: ctx.sessionManager.getSessionFile(),
        }));
      }
    } finally {
      await releaseExclusiveProcessLock(lockPath, lock.nonce);
    }
    if (admission) {
      await removeJobDir(jobDir);
      return failure(admission);
    }
    if (!job) {
      throw new Error("Oracle job record was not created.");
    }
    if (isAborted(signal)) {
      await removeJobDir(jobDir);
      return abortedResponse();
    }
    spawned = await spawnDetachedWorker(resolveWorkerScriptPath(), jobDir, { signal });
  } catch (error) {
    if (error instanceof WorkerLaunchCancelledError) {
      return abortedResponse();
    }
    if (!(error instanceof WorkerLaunchConflictError)) {
      await removeJobDir(jobDir);
    }
    if (isAborted(signal)) {
      return abortedResponse();
    }
    return failure({
      code: "dispatch_failed",
      message: `Could not dispatch Oracle worker: ${errorMessage(error)}`,
    });
  }
  track(job.id);
  const { archiveBytes, archiveFileCount, followUpToJobId, chatUrl } = input;
  const payload: SubmittedJob = {
    jobId: job.id,
    ...modelDetails(input),
    status: job.status,
    workerPid: spawned.pid,
    responsePath: job.responsePath,
    artifactsDir: job.artifactsDir,
    ...(archiveBytes === undefined ? {} : { archiveBytes }),
    ...(archiveFileCount === undefined ? {} : { archiveFileCount }),
    ...(followUpToJobId === undefined ? {} : { followUpToJobId }),
    ...(chatUrl === undefined ? {} : { chatUrl }),
  };

  const archiveNote =
    archiveBytes !== undefined
      ? ` (${String(archiveFileCount)} files, ${formatBytes(archiveBytes)})`
      : "";
  const text = [
    `Dispatched Oracle job ${job.id} (${modelLabel(job)})${archiveNote}.`,
    `Response path: ${job.responsePath}`,
    "This session will wake automatically when the job finishes.",
  ].join("\n");

  return reply(text, payload);
}

type SubmitDetails = SubmitOutput | { phase: "archiving"; provider: OracleProvider };

function submittedModel(details: SubmittedJob) {
  return `${details.provider}/${details.tier ?? details.mode ?? "default"}`;
}

function submissionError(details: SubmitDetails | undefined) {
  return details && "message" in details ? details.message : "Oracle submit failed";
}

export function registerDispatchTools(
  pi: ExtensionAPI,
  getConfig: (ctx: ExtensionContext) => OracleConfig,
  track: (id: string) => void,
): void {
  pi.registerTool<typeof preflightParams, PreflightOutput | undefined>({
    name: "oracle_preflight",
    label: "Oracle Preflight",
    description:
      "Check Oracle authentication, provider defaults, and follow-up readiness before gathering files or submitting a job.",
    parameters: preflightParams,
    outputSchema: PREFLIGHT_OUTPUT,
    async execute(
      _toolCallId,
      params,
      _signal,
      _onUpdate,
      ctx,
    ): Promise<ToolReply<PreflightOutput>> {
      const config = getConfig(ctx);
      const target = resolveTarget(params, ctx.cwd, config);
      if ("preflight" in target) {
        const { blocker, nextStep } = target.preflight;
        return reply(`${blocker} ${nextStep}`, target.preflight, true);
      }
      return preflightResult(target, config);
    },
    renderCall(args, theme) {
      const provider = typeof args.provider === "string" ? args.provider : "default";
      const target = hasText(args.followUpJobId)
        ? `follow-up ${args.followUpJobId.slice(0, 8)}`
        : provider;
      return new Text(theme.fg("toolTitle", "oracle_preflight ") + theme.fg("muted", target), 0, 0);
    },
    renderResult({ details: d }, _options, theme) {
      if (d?.ready === true) {
        return new Text(
          theme.fg("success", "✓ Ready ") +
            theme.fg("text", `${d.provider}${accountLabel(d.accountHint)}`),
          0,
          0,
        );
      }
      return new Text(
        theme.fg("error", "✗ Not ready: ") +
          theme.fg("muted", d?.blocker ?? "check details") +
          (hasText(d?.nextStep) ? `\n${theme.fg("muted", d.nextStep)}` : ""),
        0,
        0,
      );
    },
  });

  pi.registerTool<typeof submitParams, SubmitDetails | undefined>({
    name: "oracle_submit",
    label: "Oracle Submit",
    description:
      "Archive project context (optional on same-thread follow-ups) and dispatch an async ChatGPT or Grok web oracle job. Completion wakes the session automatically.",
    parameters: submitParams,
    outputSchema: SUBMIT_OUTPUT,
    async execute(_toolCallId, params, signal, onUpdate, ctx): Promise<ToolReply<SubmitOutput>> {
      if (isAborted(signal)) {
        return abortedResponse();
      }
      const config = getConfig(ctx);
      const submission = prepareSubmission(params, ctx.cwd, config);
      if ("content" in submission) {
        return submission;
      }
      const { jobId, jobDir, input, spec, requestedFiles } = submission;
      const createsArchive = requestedFiles.length > 0;
      const preAdmission = await checkQueueAdmission(config, createsArchive);
      if (preAdmission) {
        return failure(preAdmission);
      }

      if (createsArchive) {
        onUpdate?.({
          content: [{ type: "text", text: `Building ${spec.archiveFormat} context archive...` }],
          details: { phase: "archiving", provider: input.provider },
        });
        try {
          const outPath = join(jobDir, archiveFilenameForJob(jobId, spec.archiveFormat));
          const archive = await createContextArchive({
            cwd: ctx.cwd,
            files: requestedFiles,
            format: spec.archiveFormat,
            maxBytes: spec.maxArchiveBytes,
            outputPath: outPath,
            ...(signal === undefined ? {} : { signal }),
          });
          input.archivePath = archive.archivePath;
          input.archiveSha256 = archive.sha256;
          input.archiveBytes = archive.bytes;
          input.archiveFileCount = archive.fileCount;
        } catch (error) {
          await removeJobDir(jobDir);
          return archiveFailure(error, signal);
        }
      }

      if (isAborted(signal)) {
        await removeJobDir(jobDir);
        return abortedResponse();
      }
      return dispatch(input, jobDir, ctx, signal, track);
    },
    renderCall(args, theme) {
      const target = typeof args.provider === "string" ? args.provider : "default";
      const model = args.tier ?? args.mode ?? "";
      const files = args.files ?? [];
      const scope =
        files.length > 0
          ? ` [${files.slice(0, 3).join(", ")}${files.length > 3 ? ", …" : ""}]`
          : "";
      return new Text(
        theme.fg("toolTitle", "oracle_submit ") +
          theme.fg("accent", model !== "" ? `${target}/${model}` : target) +
          theme.fg("muted", scope),
        0,
        0,
      );
    },
    renderResult(result, { expanded }, theme) {
      const d = result.details;
      if (result.isError === true || !d || !("jobId" in d) || d.jobId === "") {
        return new Text(theme.fg("error", `✗ ${submissionError(d)}`), 0, 0);
      }
      const head =
        theme.fg("success", "✓ Dispatched ") +
        theme.fg("accent", d.jobId.slice(0, 8)) +
        theme.fg("muted", ` (${submittedModel(d)})`);
      if (!expanded) {
        return new Text(head, 0, 0);
      }
      const lines = [head];
      if (d.archiveBytes !== undefined) {
        lines.push(
          theme.fg(
            "dim",
            `  archive: ${d.archiveFileCount ?? 0} files (${formatBytes(d.archiveBytes)})`,
          ),
        );
      }
      if (d.responsePath !== "") {
        lines.push(theme.fg("dim", `  response: ${d.responsePath}`));
      }
      return new Text(lines.join("\n"), 0, 0);
    },
  });
}

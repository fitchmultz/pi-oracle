import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { fuzzyFilter, Text } from "@earendil-works/pi-tui";
import { Type, type Static } from "typebox";
import { CANCEL_OUTPUT, READ_OUTPUT, STATUS_OUTPUT } from "./tool-output.ts";
import { authenticateProvider } from "./auth.ts";
import {
  getProviderSpec,
  loadOracleConfig,
  normalizeProvider,
  type OracleConfig,
  type OracleProvider,
} from "./config.ts";
import {
  cancelJob,
  claimJobNotification,
  cleanJobDir,
  getJobDir,
  isTerminalStatus,
  JobWatcher,
  listJobs,
  pruneExpiredJobs,
  reconcileDeadWorker,
  resolveJobByIdOrPrefix,
  type OracleJob,
} from "./jobs.ts";
import {
  accountLabel,
  activeJobText,
  errorMessage,
  failedJobText,
  failure,
  formatJobSummaryLine,
  formatStatusReport,
  formatWakeupContent,
  fullResponseText,
  hasText,
  reply,
  terminalJobResult,
  modelDetails,
  type ToolReply,
} from "./results.ts";
import { registerDispatchTools } from "./dispatch.ts";
export { parseChatGptConversationTarget, resolveWorkerScriptPath } from "./dispatch.ts";

const AUTH_COMPLETIONS = [
  {
    value: "chatgpt",
    label: "chatgpt",
    description: "Sign in to ChatGPT (chatgpt.com) in an isolated browser",
  },
  {
    value: "grok",
    label: "grok",
    description: "Sign in to Grok (grok.com) in an isolated browser",
  },
] as const;

const CLEAN_COMPLETIONS = [
  {
    value: "all",
    label: "all",
    description: "Remove all completed, failed, and cancelled Oracle jobs for this project",
  },
] as const;

interface CompletionOption {
  readonly value: string;
  readonly label: string;
  readonly description: string;
}

function fuzzyMatchOptions(prefix: string, options: readonly CompletionOption[]) {
  const query = prefix.trimStart();
  if (/\s/.test(query)) {
    return null;
  }
  const matches = query === "" ? options : fuzzyFilter([...options], query, (opt) => opt.value);
  return matches.length === 0
    ? null
    : matches.map(({ value, label, description }) => ({ value, label, description }));
}

function getConfig(ctx: ExtensionContext): OracleConfig {
  return loadOracleConfig(ctx.cwd, { projectTrusted: ctx.isProjectTrusted() });
}

function jobStatus(job: OracleJob) {
  return {
    jobId: job.id,
    ...modelDetails(job),
    status: job.status,
    phase: job.phase,
    ...(job.chatUrl === undefined ? {} : { chatUrl: job.chatUrl }),
  };
}

function jobOutcome(job: OracleJob) {
  return {
    artifactCount: job.artifacts.length,
    ...(job.error === undefined ? {} : { error: job.error }),
  };
}

async function recentJobs(jobs: OracleJob[], limit: number) {
  const recent: OracleJob[] = [];
  for (const job of jobs.slice(0, limit)) {
    recent.push(await reconcileDeadWorker(job));
  }
  return recent;
}

async function cancelActiveJob(job: OracleJob) {
  const current = await reconcileDeadWorker(job);
  const finalJob = isTerminalStatus(current.status) ? current : await cancelJob(job.id);
  const cancelled = finalJob.status === "cancelled" && !isTerminalStatus(current.status);
  const text = cancelled
    ? `Cancelled Oracle job ${finalJob.id} (status: ${finalJob.status}).`
    : `Oracle job ${finalJob.id} is not cancellable (already ${finalJob.status}).`;
  return { text, job: finalJob, cancelled };
}

async function markTerminalJobRead(
  job: OracleJob,
  readerSessionId: string | undefined,
): Promise<void> {
  // Only the submitting session's automatic wake turn should be suppressed.
  if (hasText(readerSessionId) && job.sessionId === readerSessionId) {
    await claimJobNotification(getJobDir(job.id)).catch(() => undefined);
  }
}

export default function oracleExtension(pi: ExtensionAPI): void {
  let watcher: JobWatcher | undefined;
  let activeCtx: ExtensionContext | undefined;
  let pruning: Promise<void> | undefined;

  const updateFooterStatus = (activeCount: number) => {
    if (activeCtx?.hasUI !== true) {
      return;
    }
    if (activeCount > 0) {
      activeCtx.ui.setStatus(
        "oracle",
        activeCtx.ui.theme.fg("accent", `oracle: ${activeCount} active`),
      );
    } else {
      activeCtx.ui.setStatus("oracle", undefined);
    }
  };

  const resetWatcher = async (ctx: ExtensionContext, scannedJobs?: readonly OracleJob[]) => {
    const previous = watcher;
    activeCtx = ctx;
    await previous?.dispose();
    if (activeCtx !== ctx) {
      return;
    }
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
    await watcher.syncSessionJobs(scannedJobs);
  };

  pi.on("session_start", async (_event, ctx) => {
    const config = getConfig(ctx);
    const scannedJobs = listJobs({ includeAllProjects: true });
    const cwd = resolve(ctx.cwd);
    // A trusted project's retention override must never delete another project's history.
    const { local, other } = Object.groupBy(scannedJobs, (job) =>
      resolve(job.cwd) === cwd ? "local" : "other",
    );
    const globalConfig = other && ctx.isProjectTrusted() ? loadOracleConfig(ctx.cwd) : config;
    const prune = async (previous: Promise<void> | undefined) => {
      if (previous) {
        await previous;
      }
      if (local) {
        await pruneExpiredJobs(config, undefined, local);
      }
      if (other) {
        await pruneExpiredJobs(globalConfig, undefined, other);
      }
    };
    pruning = prune(pruning).catch((error: unknown) => {
      console.error("Could not prune expired Oracle jobs:", error);
    });
    await resetWatcher(ctx, scannedJobs);
  });

  pi.on("session_shutdown", async () => {
    const draining = watcher?.dispose();
    watcher = undefined;
    updateFooterStatus(0);
    activeCtx = undefined;
    const pendingPrune = pruning;
    pruning = undefined;
    await Promise.allSettled([draining, pendingPrune]);
  });

  // Fallback when prompt templates are disabled (--expand-prompt-templates=false).
  // Strictly scoped to direct user messages so custom wake-ups are never misinterpreted.
  pi.on("before_agent_start", (event) => {
    if (event.messageType !== "user") {
      return;
    }
    const raw = event.prompt.trim();
    const match = raw.match(/^\/(oracle-followup|oracle)(?:\s+([\s\S]+))?$/);
    if (!match) {
      return;
    }
    const [, command, args = ""] = match;
    const request = args.trim();
    const argument = request === "" ? "(none)" : request;
    const guidance =
      command === "oracle-followup"
        ? `User invoked /oracle-followup directly with arguments: ${argument}. Parse <job-id> <request>, call oracle_preflight with followUpJobId, then dispatch with oracle_submit.`
        : `User invoked /oracle directly with request: ${argument}. Call oracle_preflight first, gather concise project context, then dispatch with oracle_submit.`;
    return {
      message: {
        customType: "oracle-dispatch-request",
        content: guidance,
        display: false,
      },
    };
  });

  pi.registerMessageRenderer("oracle-command-output", (message, _options, theme) => {
    const text =
      typeof message.content === "string" ? message.content : JSON.stringify(message.content);
    return new Text(theme.fg("text", text), 0, 0);
  });

  // ---- Tools ----

  registerDispatchTools(pi, getConfig, (id) => watcher?.track(id));

  pi.registerTool({
    name: "oracle_status",
    label: "Oracle Status",
    description:
      "Inspect the status of recent jobs in this project (default 20, maximum 100), or a single job by ID/prefix.",
    parameters: Type.Object(
      {
        jobId: Type.Optional(
          Type.String({ description: "Optional job ID or unambiguous prefix." }),
        ),
        includeAllProjects: Type.Optional(
          Type.Boolean({ description: "Include jobs from other projects." }),
        ),
        limit: Type.Optional(Type.Number({ description: "Maximum jobs to return (default 20)." })),
      },
      { additionalProperties: false },
    ),
    outputSchema: STATUS_OUTPUT,
    async execute(
      _toolCallId,
      params,
      _signal,
      _onUpdate,
      ctx,
    ): Promise<ToolReply<Static<typeof STATUS_OUTPUT>>> {
      const config = getConfig(ctx);
      const options = { cwd: ctx.cwd, includeAllProjects: params.includeAllProjects };
      if (hasText(params.jobId)) {
        const lookup = resolveJobByIdOrPrefix(params.jobId, options);
        if ("error" in lookup) {
          return failure(lookup.error);
        }
        const job = await reconcileDeadWorker(lookup.job);
        return reply(formatJobSummaryLine(job), {
          ...jobStatus(job),
          responsePath: job.responsePath,
          ...jobOutcome(job),
        });
      }

      const rawJobs = listJobs(options);
      const limit = Math.max(1, Math.min(100, Math.floor(params.limit ?? 20)));
      const jobs = await recentJobs(rawJobs, limit);
      const rows = [];
      for (const job of jobs) {
        rows.push({ ...jobStatus(job), ...jobOutcome(job) });
      }
      return reply(formatStatusReport(ctx.cwd, jobs, config, limit), { jobs: rows });
    },
  });

  pi.registerTool({
    name: "oracle_read",
    label: "Oracle Read",
    description:
      "Read the saved response, conversation URL, and downloaded artifacts for an Oracle job.",
    parameters: Type.Object(
      {
        jobId: Type.String({ description: "Job ID or unambiguous prefix." }),
      },
      { additionalProperties: false },
    ),
    outputSchema: READ_OUTPUT,
    async execute(
      _toolCallId,
      params,
      _signal,
      _onUpdate,
      ctx,
    ): Promise<ToolReply<Static<typeof READ_OUTPUT>>> {
      const lookup = resolveJobByIdOrPrefix(params.jobId, { cwd: ctx.cwd });
      if ("error" in lookup) {
        return failure(lookup.error);
      }
      const job = await reconcileDeadWorker(lookup.job);
      if (!isTerminalStatus(job.status)) {
        return reply(activeJobText(job), {
          jobId: job.id,
          status: job.status,
          phase: job.phase,
          ...(job.chatUrl === undefined ? {} : { chatUrl: job.chatUrl }),
        });
      }
      await markTerminalJobRead(job, ctx.sessionManager.getSessionId());
      return terminalJobResult(job);
    },
  });

  pi.registerTool({
    name: "oracle_cancel",
    label: "Oracle Cancel",
    description: "Cancel an active Oracle job and stop its detached worker process.",
    parameters: Type.Object(
      {
        jobId: Type.String({ description: "Job ID or unambiguous prefix." }),
      },
      { additionalProperties: false },
    ),
    outputSchema: CANCEL_OUTPUT,
    async execute(
      _toolCallId,
      params,
      _signal,
      _onUpdate,
      ctx,
    ): Promise<ToolReply<Static<typeof CANCEL_OUTPUT>>> {
      const lookup = resolveJobByIdOrPrefix(params.jobId, { cwd: ctx.cwd });
      if ("error" in lookup) {
        return failure(lookup.error);
      }
      const { text, job, cancelled } = await cancelActiveJob(lookup.job);
      return reply(text, {
        jobId: job.id,
        status: job.status,
        cancelled,
        ...(job.completedAt === undefined ? {} : { completedAt: job.completedAt }),
      });
    },
  });

  // ---- Slash Commands ----

  const emitCommandOutput = (text: string) => {
    pi.sendMessage(
      { customType: "oracle-command-output", content: text, display: true },
      { triggerTurn: false },
    );
  };

  const resolveCommandJob = (needle: string, cwd: string): OracleJob | undefined => {
    try {
      const lookup = resolveJobByIdOrPrefix(needle, { cwd });
      if ("job" in lookup) {
        return lookup.job;
      }
      emitCommandOutput(lookup.error.message);
    } catch (error) {
      emitCommandOutput(errorMessage(error));
    }
    return undefined;
  };

  pi.registerCommand("oracle-auth", {
    description:
      "Authenticate ChatGPT or Grok in an isolated browser window (/oracle-auth [chatgpt|grok])",
    getArgumentCompletions: (prefix) => fuzzyMatchOptions(prefix, AUTH_COMPLETIONS),
    async handler(args, ctx) {
      const config = getConfig(ctx);
      const arg = args.trim();
      let provider: OracleProvider;
      try {
        provider = normalizeProvider(arg === "" ? undefined : arg, config.defaults.provider);
      } catch (error) {
        emitCommandOutput(errorMessage(error));
        return;
      }

      try {
        const result = await authenticateProvider(provider, config, {
          onStatus: (msg) => {
            if (ctx.hasUI) {
              ctx.ui.setStatus("oracle-auth", ctx.ui.theme.fg("accent", msg));
            }
          },
        });
        emitCommandOutput(
          `Authenticated ${getProviderSpec(provider).label}${accountLabel(result.accountHint)}. Saved session state to ${result.statePath}.`,
        );
      } catch (error) {
        emitCommandOutput(`Oracle auth failed: ${errorMessage(error)}`);
      } finally {
        if (ctx.hasUI) {
          ctx.ui.setStatus("oracle-auth", undefined);
        }
      }
    },
  });

  pi.registerCommand("oracle-status", {
    description:
      "Show Oracle provider authentication and recent jobs (/oracle-status [job-id|--all])",
    async handler(args, ctx) {
      const config = getConfig(ctx);
      const trimmed = args.trim();
      if (trimmed !== "" && trimmed !== "--all") {
        const found = resolveCommandJob(trimmed, ctx.cwd);
        if (!found) {
          return;
        }
        const job = await reconcileDeadWorker(found);
        emitCommandOutput(formatJobSummaryLine(job));
        return;
      }

      const raw = listJobs({ cwd: ctx.cwd, includeAllProjects: trimmed === "--all" });
      const jobs = await recentJobs(raw, 20);
      emitCommandOutput(formatStatusReport(ctx.cwd, jobs, config));
    },
  });

  pi.registerCommand("oracle-read", {
    description: "Read a completed Oracle job response (/oracle-read <job-id>)",
    async handler(args, ctx) {
      const needle = args.trim();
      if (needle === "") {
        emitCommandOutput("Usage: /oracle-read <job-id>");
        return;
      }
      const found = resolveCommandJob(needle, ctx.cwd);
      if (!found) {
        return;
      }
      const job = await reconcileDeadWorker(found);
      if (!isTerminalStatus(job.status)) {
        emitCommandOutput(activeJobText(job));
        return;
      }
      await markTerminalJobRead(job, ctx.sessionManager.getSessionId());
      emitCommandOutput(job.status === "complete" ? fullResponseText(job) : failedJobText(job));
    },
  });

  pi.registerCommand("oracle-cancel", {
    description: "Cancel a running Oracle job (/oracle-cancel <job-id>)",
    async handler(args, ctx) {
      const needle = args.trim();
      if (needle === "") {
        emitCommandOutput("Usage: /oracle-cancel <job-id>");
        return;
      }
      const found = resolveCommandJob(needle, ctx.cwd);
      if (!found) {
        return;
      }
      emitCommandOutput((await cancelActiveJob(found)).text);
    },
  });

  pi.registerCommand("oracle-clean", {
    description: "Remove finished Oracle job directories (/oracle-clean <job-id|all>)",
    getArgumentCompletions: (prefix) => fuzzyMatchOptions(prefix, CLEAN_COMPLETIONS),
    async handler(args, ctx) {
      const needle = args.trim();
      if (needle === "") {
        emitCommandOutput("Usage: /oracle-clean <job-id|all>");
        return;
      }
      if (needle.toLowerCase() === "all") {
        const jobs = listJobs({ cwd: ctx.cwd });
        let removed = 0;
        let skipped = 0;
        for (const job of jobs) {
          const res = await cleanJobDir(job.id);
          if (res.removed) {
            removed += 1;
          } else {
            skipped += 1;
          }
        }
        emitCommandOutput(
          `Cleaned ${removed} finished Oracle job${removed === 1 ? "" : "s"}${skipped > 0 ? ` (${skipped} active skipped)` : ""}.`,
        );
        return;
      }

      const found = resolveCommandJob(needle, ctx.cwd);
      if (!found) {
        return;
      }
      const res = await cleanJobDir(found.id);
      emitCommandOutput(
        res.removed ? `Removed Oracle job ${found.id}.` : (res.reason ?? "Could not remove job."),
      );
    },
  });
}

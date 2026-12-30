import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { CHATGPT_TIERS, GROK_MODES, ORACLE_PROVIDERS } from "./config.ts";

const closed = { additionalProperties: false };
const provider = StringEnum([...ORACLE_PROVIDERS]);
const tier = Type.Optional(StringEnum([...CHATGPT_TIERS]));
const mode = Type.Optional(StringEnum([...GROK_MODES]));
const chatUrl = Type.Optional(Type.String());
const job = { jobId: Type.String(), status: Type.String() };
const providerModel = { provider, tier, mode };
const errorFields = { message: Type.String() };
const ambiguity = {
  code: Type.Literal("ambiguous_job_id"),
  candidateJobIds: Type.Array(Type.String()),
};
const lookupErrors = [
  Type.Object({ ...errorFields, code: Type.Literal("job_not_found") }, closed),
  Type.Object({ ...errorFields, ...ambiguity }, closed),
] as const;
const artifact = Type.Object(
  {
    name: Type.String(),
    path: Type.String(),
    bytes: Type.Integer(),
    sha256: Type.String(),
  },
  closed,
);

const preflightBlocked = {
  ready: Type.Literal(false),
  provider: Type.Optional(provider),
  blocker: Type.String(),
  nextStep: Type.String(),
};
export const PREFLIGHT_OUTPUT = Type.Union([
  Type.Object(preflightBlocked, closed),
  Type.Object({ ...preflightBlocked, ...ambiguity }, closed),
  Type.Object(
    {
      ready: Type.Boolean(),
      provider,
      defaultTier: tier,
      defaultMode: mode,
      authenticated: Type.Boolean(),
      accountHint: Type.Optional(Type.String()),
      authenticatedAt: Type.Optional(Type.String()),
      archiveFormat: StringEnum(["tar.zst", "tar.gz"]),
      maxArchiveBytes: Type.Integer(),
      browserSource: StringEnum(["env", "bundled-native", "bundled-js", "path"]),
      followUpJobId: Type.Optional(Type.String()),
      chatUrl,
      blocker: Type.Optional(Type.String()),
      nextStep: Type.Optional(Type.String()),
    },
    closed,
  ),
]);

export const SUBMIT_OUTPUT = Type.Union([
  Type.Object(
    {
      ...job,
      ...providerModel,
      workerPid: Type.Integer(),
      responsePath: Type.String(),
      artifactsDir: Type.String(),
      archiveBytes: Type.Optional(Type.Integer()),
      archiveFileCount: Type.Optional(Type.Integer()),
      followUpToJobId: Type.Optional(Type.String()),
      chatUrl,
    },
    closed,
  ),
  ...lookupErrors,
  Type.Object(
    {
      ...errorFields,
      code: StringEnum([
        "aborted",
        "empty_prompt",
        "provider_mismatch",
        "missing_chat_url",
        "invalid_conversation_id",
        "conflicting_follow_up_targets",
        "invalid_model",
        "files_required",
        "queue_full",
        "storage_full",
        "archive_failed",
        "dispatch_failed",
      ]),
    },
    closed,
  ),
  Type.Object({ ...errorFields, code: Type.Literal("auth_required"), provider }, closed),
  Type.Object(
    {
      ...errorFields,
      code: Type.Literal("archive_too_large"),
      archiveBytes: Type.Integer({
        description:
          "Lower bound on the compressed archive size in bytes. Compression stops at the first chunk over the limit.",
      }),
      maxBytes: Type.Integer(),
      fileCount: Type.Integer(),
      topDirectories: Type.Array(
        Type.Object(
          {
            path: Type.String(),
            rawBytes: Type.Integer(),
            fileCount: Type.Integer(),
          },
          closed,
        ),
      ),
    },
    closed,
  ),
]);

const statusJob = {
  ...job,
  ...providerModel,
  phase: Type.String(),
  chatUrl,
  artifactCount: Type.Integer(),
  error: Type.Optional(Type.String()),
};
export const STATUS_OUTPUT = Type.Union([
  Type.Object({ ...statusJob, responsePath: Type.String() }, closed),
  Type.Object({ jobs: Type.Array(Type.Object(statusJob, closed)) }, closed),
  ...lookupErrors,
]);

export const READ_OUTPUT = Type.Union([
  Type.Object(
    {
      ...job,
      ...providerModel,
      status: Type.Literal("complete"),
      chatUrl,
      responsePath: Type.String(),
      artifacts: Type.Array(artifact),
      artifactWarnings: Type.Optional(Type.Array(Type.String())),
      responseText: Type.String({
        description: "Bounded response preview; read responsePath for the full response.",
      }),
      responseTruncated: Type.Boolean(),
    },
    closed,
  ),
  Type.Object({ ...job, phase: Type.String(), chatUrl }, closed),
  Type.Object(
    { ...job, error: Type.Optional(Type.String()), workerLogPath: Type.String() },
    closed,
  ),
  ...lookupErrors,
]);

export const CANCEL_OUTPUT = Type.Union([
  Type.Object(
    {
      ...job,
      cancelled: Type.Boolean(),
      completedAt: Type.Optional(Type.String()),
    },
    closed,
  ),
  ...lookupErrors,
]);

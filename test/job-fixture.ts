import { writeFile } from "node:fs/promises";
import { DEFAULT_ORACLE_CONFIG } from "../extensions/oracle/config.ts";
import {
  createJobRecord,
  getJobJsonPath,
  writeJsonAtomic,
  type CreateJobInput,
  type OracleJob,
} from "../extensions/oracle/job-store.ts";

type JobPatch = Partial<
  Pick<
    OracleJob,
    | "status"
    | "phase"
    | "workerPid"
    | "workerStartToken"
    | "createdAt"
    | "updatedAt"
    | "completedAt"
  >
>;

type SeedJobOptions = Omit<CreateJobInput, "provider" | "prompt" | "config"> &
  JobPatch & {
    provider?: CreateJobInput["provider"];
    prompt?: string;
    responseText?: string;
    ageMs?: number;
  };

export async function seedJob({
  provider = "chatgpt",
  responseText,
  ageMs,
  status,
  phase,
  workerPid,
  workerStartToken,
  createdAt,
  updatedAt,
  completedAt,
  ...input
}: SeedJobOptions): Promise<{ job: OracleJob; jobDir: string }> {
  const { job, jobDir } = await createJobRecord({
    ...(provider === "chatgpt" ? { tier: "instant" } : { mode: "fast" }),
    prompt: input.id ?? "Seeded Oracle job",
    ...input,
    provider,
    config: DEFAULT_ORACLE_CONFIG,
  });
  if (responseText !== undefined) {
    await writeFile(job.responsePath, responseText);
  }
  const timestamp = ageMs === undefined ? undefined : new Date(Date.now() - ageMs).toISOString();
  const changes: JobPatch = {};
  if (status !== undefined) {
    changes.status = status;
  }
  if (phase !== undefined) {
    changes.phase = phase;
  } else if (status === "complete" || status === "failed" || status === "cancelled") {
    changes.phase = status;
  }
  if (workerPid !== undefined) {
    changes.workerPid = workerPid;
  }
  if (workerStartToken !== undefined) {
    changes.workerStartToken = workerStartToken;
  }
  if (createdAt !== undefined) {
    changes.createdAt = createdAt;
  }
  if (timestamp !== undefined) {
    changes.updatedAt = timestamp;
    changes.completedAt = timestamp;
  }
  if (updatedAt !== undefined) {
    changes.updatedAt = updatedAt;
  }
  if (completedAt !== undefined) {
    changes.completedAt = completedAt;
  }
  if (Object.keys(changes).length > 0) {
    Object.assign(job, changes);
    await writeJsonAtomic(getJobJsonPath(jobDir), job);
  }
  return { job, jobDir };
}

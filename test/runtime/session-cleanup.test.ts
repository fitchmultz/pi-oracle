import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { readJob } from "../../extensions/oracle/jobs.ts";
import { seedJob } from "../job-fixture.ts";
import { createOracleWorkspace, openOracleSession, type OracleWorkspace } from "./sdk-fixture.ts";

async function runSessionStart(
  workspace: OracleWorkspace,
  cwd: string,
  projectTrusted: boolean,
): Promise<void> {
  await using _session = await openOracleSession(workspace, { cwd, projectTrusted });
}

await test("session_start scopes project cleanup retention to matching cwd while preserving global pruning", async (t) => {
  const workspace = await createOracleWorkspace(t, "oracle-cleanup-scope-", { readme: false });
  const projectA = join(workspace.root, "project-a");
  const projectAPrefix = join(workspace.root, "project-a-other");
  const projectB = join(workspace.root, "project-b");
  for (const dir of [join(projectA, ".pi"), projectAPrefix, projectB]) {
    await mkdir(dir, { recursive: true });
  }
  await writeFile(
    join(workspace.agentDir, "oracle.json"),
    JSON.stringify({
      cleanup: { completeJobRetentionMs: 600_000, failedJobRetentionMs: 1_200_000 },
    }),
  );

  const zeroCleanup = JSON.stringify({
    cleanup: { completeJobRetentionMs: 0, failedJobRetentionMs: 0 },
  });
  await writeFile(join(projectA, ".pi", "oracle.json"), zeroCleanup);
  await seedJob({ id: "a-recent", cwd: projectA, status: "complete", ageMs: 5_000 });
  await seedJob({ id: "b-recent", cwd: projectB, status: "complete", ageMs: 5_000 });
  await seedJob({ id: "b-expired", cwd: projectB, status: "failed", ageMs: 1_500_000 });
  await seedJob({ id: "a-prefix", cwd: projectAPrefix, status: "complete", ageMs: 5_000 });
  await runSessionStart(workspace, `${projectA}/`, true);
  assert.equal(readJob("a-recent"), undefined);
  assert.ok(readJob("b-recent"));
  assert.ok(readJob("a-prefix"));
  assert.equal(readJob("b-expired"), undefined);

  await writeFile(
    join(projectA, ".pi", "oracle.json"),
    JSON.stringify({ cleanup: { completeJobRetentionMs: 86_400_000 } }),
  );
  await seedJob({ id: "a-kept", cwd: projectA, status: "complete", ageMs: 900_000 });
  await seedJob({ id: "b-global", cwd: projectB, status: "complete", ageMs: 900_000 });
  await runSessionStart(workspace, projectA, true);
  assert.ok(readJob("a-kept"));
  assert.equal(readJob("b-global"), undefined);

  await writeFile(join(projectA, ".pi", "oracle.json"), zeroCleanup);
  await seedJob({ id: "untrusted-a", cwd: projectA, status: "complete", ageMs: 5_000 });
  await seedJob({ id: "untrusted-b-expired", cwd: projectB, status: "complete", ageMs: 900_000 });
  await runSessionStart(workspace, projectA, false);
  assert.ok(readJob("untrusted-a"));
  assert.equal(readJob("untrusted-b-expired"), undefined);
});

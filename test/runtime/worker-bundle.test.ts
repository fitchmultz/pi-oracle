import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { DEFAULT_ORACLE_CONFIG, getOracleStatePath } from "../../extensions/oracle/config.ts";
import { createJobRecord, readJob } from "../../extensions/oracle/jobs.ts";
import { oracleDir } from "../support.ts";

const BUILT_WORKER_SRC = fileURLToPath(
  new URL("../../extensions/oracle/worker.mjs", import.meta.url),
);

await test("plain Node runs the installed worker with and without saved authentication", async (t) => {
  const root = await oracleDir(t, "oracle-nm-worker-");
  const pkgWorkerDir = join(root, "node_modules", "pi-oracle", "extensions", "oracle");
  const dataDir = join(root, "data");
  await mkdir(pkgWorkerDir, { recursive: true });
  await mkdir(join(dataDir, "state"), { recursive: true });

  const nmWorkerPath = join(pkgWorkerDir, "worker.mjs");
  await copyFile(BUILT_WORKER_SRC, nmWorkerPath);

  const mockDriverMjs = join(root, "mock-driver.mjs");
  await writeFile(
    mockDriverMjs,
    `export async function run(ctx) {
      await ctx.onConversation({ chatUrl: "https://grok.com/c/nm-test-1" });
      return { responseText: "Ran from node_modules worker.mjs!", chatUrl: "https://grok.com/c/nm-test-1", artifacts: [] };
    }\n`,
  );

  const run = (jobDir: string, driver?: string) =>
    promisify(execFile)(process.execPath, [nmWorkerPath, jobDir], {
      env: { ...process.env, PI_ORACLE_DRIVER_MODULE: driver },
      signal: t.signal,
    });

  const { job: unauthJob, jobDir: unauthDir } = await createJobRecord({
    provider: "chatgpt",
    tier: "instant",
    cwd: root,
    prompt: "No auth check",
    config: DEFAULT_ORACLE_CONFIG,
  });
  await assert.rejects(run(unauthDir), { code: 1 });
  const unauthDone = readJob(unauthJob.id);
  assert.equal(unauthDone?.status, "failed");
  assert.match(unauthDone.error ?? "", /no saved chatgpt authentication/i);

  await writeFile(
    getOracleStatePath("grok"),
    JSON.stringify({ cookies: [{ name: "sid", value: "ok" }] }),
  );
  const { job: okJob, jobDir: okDir } = await createJobRecord({
    provider: "grok",
    mode: "fast",
    cwd: root,
    prompt: "Node modules worker check",
    config: DEFAULT_ORACLE_CONFIG,
  });
  await run(okDir, mockDriverMjs);
  const okDone = readJob(okJob.id);
  assert.equal(okDone?.status, "complete");
  assert.equal(
    (await readFile(okDone.responsePath, "utf8")).trim(),
    "Ran from node_modules worker.mjs!",
  );
});

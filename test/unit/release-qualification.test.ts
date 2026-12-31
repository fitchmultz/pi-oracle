import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { lstat, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { parseRecord, testDir } from "../support.ts";

const FORK_REF = "a".repeat(40);
const WRONG_REF = "c".repeat(40);
const OFFICIAL_VERSION = "1.12.0";
const SHA256 = "b".repeat(64);

const WORKSPACE = `
import { mkdirSync } from "node:fs";
export function isolatedEnvironment(dir) {
  mkdirSync(dir, { recursive: true });
  return { FAIL_FORK: process.env.FAIL_FORK };
}
`;

const HOSTS = `
import { join } from "node:path";
export async function prepareHost(dir, flavor, target) {
  return flavor === "official"
    ? { cli: join(dir, "official-pi"), version: target, packageDir: join(dir, "official-package") }
    : { cli: join(dir, "fork-pi"), version: "1.12.0-fork", packageDir: target,
        provenance: { ref: process.env.FORK_REF } };
}
`;

const PRIVATE_DIRS = [
  "packed-install/pi-project",
  "packed-install/pack",
  "agent1",
  "sessions1",
  "jobs1",
] as const;

const SMOKE = `
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";

const env = process.env;
const [command, ...args] = process.argv.slice(2);
const { values } = parseArgs({ args, options: { mode: { type: "string" } } });
const flavor = basename(env.PI_ORACLE_REAL_TEST_ARTIFACT_ROOT);
const run = join(env.PI_ORACLE_REAL_TEST_ARTIFACT_ROOT, "run");
for (const dir of ${JSON.stringify(PRIVATE_DIRS)}) {
  mkdirSync(join(run, dir), { recursive: true });
  writeFileSync(join(run, dir, "private.txt"), "do not retain");
}
writeFileSync(join(run, "summary.json"), JSON.stringify({
  packageName: JSON.parse(readFileSync("package.json", "utf8")).name,
  host: basename(env.PI_HOST_CLI),
  version: env.PI_COMPAT_EXPECTED_VERSION,
  packageDir: env.PI_PACKAGE_DIR,
  tarball: env.PI_ORACLE_RELEASE_TARBALL,
  sha256: env.PI_ORACLE_RELEASE_SHA256,
  command,
  mode: values.mode,
}));
if (flavor === "fork" && env.FAIL_FORK === "1") process.exitCode = 1;
`;

async function qualify(t: TestContext, options: { forkRef?: string; failFork?: boolean } = {}) {
  const root = await testDir(t, "oracle-qualification-");
  const automation = join(root, "automation");
  const candidate = join(root, "candidate");
  const extension = join(root, "extension");
  const fork = join(root, "fork");
  const evidence = join(root, "evidence");
  const scratch = join(root, "scratch");
  const filename = "pi-oracle-0.0.0-test.tgz";
  const tarball = join(candidate, filename);
  for (const dir of [
    join(automation, "scripts"),
    join(extension, "scripts"),
    candidate,
    fork,
    evidence,
  ]) {
    await mkdir(dir, { recursive: true });
  }
  await writeFile(join(automation, "scripts/workspace.mjs"), WORKSPACE);
  await writeFile(join(automation, "scripts/hosts.mjs"), HOSTS);
  await writeFile(join(extension, "scripts/oracle-real-smoke.mjs"), SMOKE);
  await writeFile(join(extension, "package.json"), JSON.stringify({ name: "fixture-extension" }));
  await writeFile(join(candidate, "release.json"), JSON.stringify({ filename, sha256: SHA256 }));
  await writeFile(tarball, "stub-tarball");
  await writeFile(join(evidence, "caller.txt"), "keep");

  const script = fileURLToPath(new URL("../../scripts/release-qualification.mjs", import.meta.url));
  const result = spawnSync(
    process.execPath,
    [
      script,
      "--automation-dir",
      automation,
      "--candidate-dir",
      candidate,
      "--extension-dir",
      extension,
      "--fork-dir",
      fork,
      "--evidence-root",
      evidence,
      "--temp-root",
      scratch,
      "--official-version",
      OFFICIAL_VERSION,
      "--fork-ref",
      FORK_REF,
    ],
    {
      encoding: "utf8",
      env: {
        FORK_REF: options.forkRef ?? FORK_REF,
        FAIL_FORK: options.failFork === true ? "1" : "0",
      },
    },
  );
  return { result, evidence, scratch, tarball, fork };
}

async function managedEvidence(evidence: string) {
  const entries = await readdir(evidence, { withFileTypes: true });
  const runs = entries.filter((entry) => entry.isDirectory() && entry.name.startsWith("qual-"));
  assert.equal(runs.length, 1);
  const [run] = runs;
  assert.ok(run);
  return join(evidence, run.name);
}

async function summary(evidence: string, flavor: "official" | "fork") {
  const run = join(evidence, flavor, "run");
  for (const dir of PRIVATE_DIRS) {
    await assert.rejects(lstat(join(run, dir)), { code: "ENOENT" }, `${dir} should be pruned`);
  }
  return parseRecord(await readFile(join(run, "summary.json"), "utf8"));
}

await test("qualifies the retained candidate on both hosts and preserves only reviewable evidence", async (t) => {
  const { result, evidence, scratch, tarball, fork } = await qualify(t);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await readFile(join(evidence, "caller.txt"), "utf8"), "keep");
  assert.deepEqual(await readdir(scratch), []);
  const managed = await managedEvidence(evidence);

  for (const [flavor, version] of [
    ["official", OFFICIAL_VERSION],
    ["fork", "1.12.0-fork"],
  ] as const) {
    const report = await summary(managed, flavor);
    assert.equal(report["packageName"], "fixture-extension");
    assert.equal(report["host"], `${flavor}-pi`);
    assert.equal(report["version"], version);
    assert.equal(report["tarball"], tarball);
    assert.equal(report["sha256"], SHA256);
    assert.equal(report["command"], "run");
    assert.equal(report["mode"], "packed");
    const packageDir = report["packageDir"];
    assert.ok(typeof packageDir === "string");
    if (flavor === "fork") {
      assert.equal(packageDir, fork);
    } else {
      assert.equal(basename(packageDir), "official-package");
    }
  }
});

await test("a fork provenance mismatch prevents fork smoke and still cleans up", async (t) => {
  const { result, evidence, scratch } = await qualify(t, { forkRef: WRONG_REF });
  assert.equal(result.status, 1, result.stderr);
  assert.ok(result.stderr.includes(WRONG_REF) && result.stderr.includes(FORK_REF), result.stderr);
  assert.deepEqual(await readdir(scratch), []);
  const managed = await managedEvidence(evidence);
  assert.deepEqual(await readdir(managed), ["official"]);
  await summary(managed, "official");
});

await test("a failed smoke preserves its summary and removes private artifacts and scratch", async (t) => {
  const { result, evidence, scratch } = await qualify(t, { failFork: true });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Qualification smoke failed for fork host/);
  assert.deepEqual(await readdir(scratch), []);
  await summary(await managedEvidence(evidence), "fork");
});

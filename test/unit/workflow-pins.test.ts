import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { testDir } from "../support.ts";

const CHECK_PINS = fileURLToPath(new URL("../../scripts/check-pins.mjs", import.meta.url));
const AUTOMATION = "fitchmultz/.github/.github";
const SHA = "a".repeat(40);
const DIGEST = "b".repeat(64);
const NPM = "npm@11.21.0";
const PLAN_REF = "${{ needs.plan.outputs.automation-ref }}";
const RELEASE_JOB = `  release:\n    uses: ${AUTOMATION}/workflows/npm-release.yml@${SHA}`;

function checkPins(root: string) {
  return spawnSync(process.execPath, [CHECK_PINS, "--root", root], { encoding: "utf8" });
}

async function workflowRoot(t: TestContext, workflows: Readonly<Record<string, string>>) {
  const root = await testDir(t, "oracle-workflow-pins-");
  const base = `ubuntu:24.04@sha256:${DIGEST}`;
  await mkdir(join(root, ".github/workflows"), { recursive: true });
  await mkdir(join(root, "scripts/platform-smoke"), { recursive: true });
  await writeFile(join(root, "package.json"), JSON.stringify({ packageManager: NPM }));
  await writeFile(
    join(root, "scripts/platform-smoke/Dockerfile.ubuntu"),
    `FROM ${base}\nRUN npm install -g --ignore-scripts ${NPM}\n`,
  );
  await writeFile(
    join(root, "platform-smoke.config.mjs"),
    `export default { ubuntuContainerBaseImage: "${base}" };\n`,
  );
  for (const [file, workflow] of Object.entries(workflows)) {
    await writeFile(join(root, ".github/workflows", file), `${workflow}\n`);
  }
  return root;
}

function checkout(repository: string, ref?: string, path?: string) {
  return [
    `      - uses: actions/checkout@${SHA}`,
    "        with:",
    `          Repository: ${repository}`,
    ...(ref === undefined ? [] : [`          Ref: ${ref}`]),
    ...(path === undefined ? [] : [`          path: ${path}`]),
  ].join("\n");
}

await test("accepts current workflow pins and resolved or aligned automation checkouts", async (t) => {
  const root = await workflowRoot(t, {
    "ci.yml": `jobs: !!map &jobs
  build:
    env: { TEXT: "*note" }
    container: node:26@sha256:${DIGEST}
    services: { redis: { image: redis:7@sha256:${DIGEST} } }
    steps: &steps !!seq
      - &step
        uses: &u !!str example/image-action@${SHA}
        with: { image: node:26 }
      - uses: docker://alpine@sha256:${DIGEST}
${checkout('"  FitchMultz/.GitHub  "', `" ${SHA} "`)}
${checkout("fitchmultz/.github", PLAN_REF)}
${checkout("fitchmultz/pi-oracle", "${{ needs.plan.outputs.source }}")}
${RELEASE_JOB}`,
  });
  const fixture = checkPins(root);
  assert.equal(fixture.status, 0, fixture.stderr);
  const repo = checkPins(fileURLToPath(new URL("../../", import.meta.url)));
  assert.equal(repo.status, 0, repo.stderr);
});

await test("rejects unpinned, ambiguous, and split workflow references in one scan", async (t) => {
  const refs = {
    workflow: "c".repeat(40),
    action: "d".repeat(40),
    localInput: "e".repeat(40),
    sharedInput: "f".repeat(40),
    checkout: "a1".repeat(20),
    owner: "a2".repeat(20),
    path: "a3".repeat(20),
    dynamic: "a4".repeat(20),
  };
  const root = await workflowRoot(t, {
    "00-pinned.yml": `jobs:\n${RELEASE_JOB}`,
    "unpinned.yml": String.raw`jobs: &jobs
  build:
    container: &c { image: !<tag:yaml.org,2002:str> node:26 }
    services: { redis: { image: redis:7 } }
    steps: &steps [{ "\u0075ses": &u actions/checkout@v7 }, { uses: docker://alpine:3.20 }]
  scalar_container: { container: python:3 }
  reusable: { uses: external-org/reusable/.github/workflows/ci.yml@main }`,
    "alias-and-merge.yml": `saved: &jobs { build: { steps: [{ uses: actions/checkout@v7 }] } }
jobs: { <<: *jobs }`,
    "invalid-escape.yml": String.raw`jobs: { build: { steps: [{ "\qses": actions/checkout@v7 }] } }`,
    "not-a-workflow.yml": "[name, ci]",
    "missing-jobs.yml": "name: ci",
    "invalid-jobs.yml": "jobs: scalar",
    "invalid-call.yml": "jobs: { build: { uses: {} } }",
    "invalid-steps.yml": `jobs:
  malformed: scalar
  invalid_container: { container: [] }
  invalid_service: { services: { db: [] } }
  wrong_steps: { steps: {} }
  wrong_step: { steps: [scalar] }
  wrong_uses: { steps: [{ uses: [] }] }
  invalid_services: { services: [] }
  missing_image: { container: {} }
  wrong_image: { container: { image: [] } }`,
    "npm-release.yml": `jobs:
  compatibility:
    uses: ${AUTOMATION}/workflows/pi-compatibility.yml@${refs.workflow}
  checks:
    uses: ./.github/workflows/pi-compatibility.yml
    with: { AUTOMATION-REF: ${refs.localInput} }
  prepare:
    uses: ${AUTOMATION}/workflows/npm-release-prepare.yml@${SHA}
    with: { automation-ref: ${refs.sharedInput} }
  qualification:
    steps:
      - uses: ${AUTOMATION}/actions/npm-publish@${refs.action}
${checkout('"  FitchMultz/.GitHub  "', refs.checkout)}
${checkout("${{ github.repository_owner }}/.github", refs.owner, "other")}
${checkout("another/repository", refs.path, "./automation/")}
${checkout("another/repository", refs.dynamic, "${{ env.CHECKOUT_DIR }}")}
${checkout("fitchmultz/.github", `"\\u00a0${SHA}"`)}
${checkout("fitchmultz/.github", "main")}
${checkout("fitchmultz/.github", "${{ needs.plan.outputs.source }}")}
${checkout("fitchmultz/.github")}`,
  });

  const result = checkPins(root);
  assert.equal(result.status, 1, result.stderr);
  for (const failure of [
    /"actions\/checkout@v7".*40-character.*commit SHA/,
    /"external-org\/reusable\/.*@main".*40-character.*commit SHA/,
    /"docker:\/\/alpine:3\.20".*@sha256:/,
    /"node:26".*@sha256:/,
    /"python:3".*@sha256:/,
    /"redis:7".*@sha256:/,
    /aliases.*cannot bypass pin verification/,
    /merge keys.*cannot bypass pin verification/,
    /YAML parse error.*\\q/,
    /workflow root must be a YAML mapping/,
    /workflow must declare jobs/,
    /jobs must be a YAML mapping/,
    /job "malformed" must be a YAML mapping/,
    /container must be a pinned image string or mapping/,
    /service "db" must be a pinned image string or mapping/,
    /steps must be a YAML sequence/,
    /step must be a YAML mapping/,
    /invalid-call\.yml:.*uses value must be a string scalar/,
    /invalid-steps\.yml:.*uses value must be a string scalar/,
    /services must be a YAML mapping/,
    /container mapping must declare a pinned image/,
    /container\.image must be a string scalar/,
    ...Object.values(refs).map(
      (ref) => new RegExp(`release automation pin "${ref}" does not match "${SHA}"`),
    ),
  ]) {
    assert.match(result.stderr, failure);
  }
  assert.equal(
    [...result.stderr.matchAll(/automation checkout ref must use the shared commit SHA/g)].length,
    4,
    result.stderr,
  );
});

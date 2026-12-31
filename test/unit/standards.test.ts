import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseRecord } from "../support.ts";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const CHECK_PINS_SCRIPT = fileURLToPath(new URL("../../scripts/check-pins.mjs", import.meta.url));
const RELEASE_QUAL_SCRIPT = fileURLToPath(
  new URL("../../scripts/release-qualification.mjs", import.meta.url),
);
const CHECK_WAIVERS_SCRIPT = fileURLToPath(
  new URL("../../tools/check-waivers.mjs", import.meta.url),
);

const VALID_COMMIT_SHA = "a".repeat(40);
const VALID_DIGEST = "b".repeat(64);
const VALID_BASE_IMAGE = `ubuntu:24.04@sha256:${VALID_DIGEST}`;
const DEFAULT_WORKFLOW = [
  "name: ci",
  "jobs:",
  "  build:",
  "    runs-on: ubuntu-latest",
  "    steps:",
  `      - uses: actions/checkout@${VALID_COMMIT_SHA}`,
  `      - uses: docker://alpine@sha256:${VALID_DIGEST}`,
  "  release:",
  `    uses: fitchmultz/.github/.github/workflows/npm-release.yml@${VALID_COMMIT_SHA}`,
  "",
].join("\n");
const DEFAULT_DOCKERFILE = [
  `FROM ${VALID_BASE_IMAGE}`,
  "RUN npm install -g --ignore-scripts npm@11.21.0",
  "",
].join("\n");

interface PinFixtureOverrides {
  workflow?: string;
  dockerfile?: string;
  platformConfig?: string;
}

async function writePinFixture(root: string, overrides: PinFixtureOverrides = {}): Promise<void> {
  await mkdir(join(root, ".github", "workflows"), { recursive: true });
  await mkdir(join(root, "scripts", "platform-smoke"), { recursive: true });
  await writeFile(
    join(root, ".github", "workflows", "ci.yml"),
    overrides.workflow ?? DEFAULT_WORKFLOW,
  );
  await writeFile(join(root, "package.json"), JSON.stringify({ packageManager: "npm@11.21.0" }));
  await writeFile(
    join(root, "scripts", "platform-smoke", "Dockerfile.ubuntu"),
    overrides.dockerfile ?? DEFAULT_DOCKERFILE,
  );
  await writeFile(
    join(root, "platform-smoke.config.mjs"),
    overrides.platformConfig ??
      `export default { ubuntuContainerBaseImage: "${VALID_BASE_IMAGE}" };\n`,
  );
}

function runNodeScript(
  scriptPath: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: options.cwd ?? REPO_ROOT,
    env: options.env ?? process.env,
    encoding: "utf8",
  });
}

await test("compiler comment checks catch non-LF directives without banning negative tests", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "oracle-comments-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const blocked = {
    "cr.ts": "/* text\r * @ts-ignore */",
    "ls.ts": "/* text\u2028 * @ts-ignore */",
    "ps.ts": "/* text\u2029 * @ts-ignore */",
    "case.ts": "// @TS-NOCHECKK",
    "script.mjs": "// @ts-ignore",
  };
  for (const [name, comment] of Object.entries(blocked)) {
    await writeFile(join(dir, name), `${comment}\nexport const value = 1;\n`);
  }
  await writeFile(
    join(dir, "control.test-d.ts"),
    '// @TS-NOCHECKword\n/* text\r * @ts-expect-error: numbers are not strings */\nexport const value: string = 1;\nexport const example = "// @ts-ignore";\n',
  );
  const result = runNodeScript(join(REPO_ROOT, "node_modules/oxlint/bin/oxlint"), [
    "--format=unix",
    "-c",
    ".oxlintrc.json",
    dir,
  ]);
  assert.equal(result.status, 1, result.stderr);
  const findings = result.stdout.split("\n").filter((line) => line.includes("compiler-comments("));
  for (const name of Object.keys(blocked)) {
    assert.ok(
      findings.some((line) => line.includes(`${name}:`)),
      result.stdout,
    );
  }
  assert.doesNotMatch(result.stdout, /control\.test-d\.ts/);
});

await test("scripts/check-pins.mjs enforces workflow, container, and Dockerfile pinning", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-pins-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  await writePinFixture(root);
  const clean = runNodeScript(CHECK_PINS_SCRIPT, ["--root", root]);
  assert.equal(clean.status, 0, clean.stderr);
  assert.equal(clean.stderr, "");

  const cases: ReadonlyArray<{
    name: string;
    overrides: PinFixtureOverrides;
    expectedError?: RegExp;
  }> = [
    {
      name: "rejects unpinned third-party action tag",
      overrides: {
        workflow: "name: ci\njobs:\n  build:\n    steps:\n      - uses: actions/checkout@v7\n",
      },
      expectedError: /40-character lowercase hex commit SHA/,
    },
    {
      name: "checks unpinned actions under anchored jobs",
      overrides: {
        workflow: "jobs: &jobs\n  build:\n    steps:\n      - uses: actions/checkout@v7\n",
      },
      expectedError: /\.github\/workflows\/ci\.yml:4: .*"actions\/checkout@v7".*commit SHA/,
    },
    {
      name: "checks unpinned actions under anchored steps and uses",
      overrides: {
        workflow:
          "jobs:\n  build:\n    steps: &steps # note\n      - uses: &u actions/checkout@v7\n",
      },
      expectedError: /\.github\/workflows\/ci\.yml:4: .*"actions\/checkout@v7".*commit SHA/,
    },
    {
      name: "checks unpinned tagged images in anchored flow containers",
      overrides: {
        workflow:
          "jobs:\n  build:\n    container: &c { image: !<tag:yaml.org,2002:str> node:26 }\n",
      },
      expectedError: /\.github\/workflows\/ci\.yml:3: container image "node:26" must be pinned/,
    },
    {
      name: "passes pinned jobs with block and inline node properties",
      overrides: {
        workflow: DEFAULT_WORKFLOW.replace("jobs:", "jobs: !!map &jobs")
          .replace("steps:", "steps: &steps !!seq")
          .replace("- uses:", "- &step\n        uses: &u !!str")
          .replace("  build:", '  build:\n    env: { TEXT: "*note" }'),
      },
    },
    {
      name: "rejects jobs alias",
      overrides: { workflow: "saved: &jobs { build: {} }\njobs: *jobs\n" },
      expectedError: /\.github\/workflows\/ci\.yml:2: .*aliases.*cannot bypass pin verification/,
    },
    {
      name: "rejects aliases in nested flow mappings",
      overrides: { workflow: "jobs: { build: { env: { REUSE: *env } } }\n" },
      expectedError: /\.github\/workflows\/ci\.yml:1: .*aliases.*cannot bypass pin verification/,
    },
    {
      name: "rejects block merge keys in jobs",
      overrides: {
        workflow: "jobs:\n  build:\n    <<: { steps: [{ uses: actions/checkout@v7 }] }\n",
      },
      expectedError: /\.github\/workflows\/ci\.yml:3: .*merge keys.*cannot bypass pin verification/,
    },
    {
      name: "rejects flow merge keys in steps",
      overrides: {
        workflow: "jobs: { build: { steps: [{ <<: { uses: actions/checkout@v7 } }] } }\n",
      },
      expectedError: /\.github\/workflows\/ci\.yml:1: .*merge keys.*cannot bypass pin verification/,
    },
    {
      name: "rejects unpinned action in flow-style steps",
      overrides: {
        workflow: "name: ci\njobs:\n  build:\n    steps: [{ uses: actions/checkout@v7 }]\n",
      },
      expectedError: /40-character lowercase hex commit SHA/,
    },
    {
      name: "rejects unpinned action with quoted uses key and value",
      overrides: {
        workflow: 'name: ci\njobs:\n  build:\n    steps:\n      - "uses": "actions/checkout@v7"\n',
      },
      expectedError: /40-character lowercase hex commit SHA/,
    },
    {
      name: "decodes Unicode-escaped quoted uses key and rejects unpinned action",
      overrides: {
        workflow:
          'name: ci\njobs:\n  build:\n    steps:\n      - "\\u0075ses": actions/checkout@v7\n',
      },
      expectedError: /40-character lowercase hex commit SHA/,
    },
    {
      name: "rejects unsupported YAML escape sequences in quoted scalars",
      overrides: {
        workflow: 'name: ci\njobs:\n  build:\n    steps:\n      - "\\qses": actions/checkout@v7\n',
      },
      expectedError: /Invalid escape sequence \\q/,
    },
    {
      name: "rejects reusable workflows from other repositories at @main",
      overrides: {
        workflow:
          "name: ci\njobs:\n  build:\n    uses: external-org/reusable/.github/workflows/ci.yml@main\n",
      },
      expectedError: /ci\.yml@main".*40-character lowercase hex commit SHA/,
    },
    {
      name: "rejects first-party release workflows at @main",
      overrides: {
        workflow: DEFAULT_WORKFLOW.replace(
          `npm-release.yml@${VALID_COMMIT_SHA}`,
          "npm-release.yml@main",
        ),
      },
      expectedError: /npm-release\.yml@main".*40-character lowercase hex commit SHA/,
    },
    {
      name: "rejects unpinned docker:// image",
      overrides: {
        workflow: "name: ci\njobs:\n  build:\n    steps:\n      - uses: docker://alpine:3.20\n",
      },
      expectedError: /docker:\/\/ action "docker:\/\/alpine:3\.20" must be pinned with @sha256:/,
    },
    {
      name: "rejects unpinned job container",
      overrides: {
        workflow: DEFAULT_WORKFLOW.replace("    steps:", "    container: node:26\n    steps:"),
      },
      expectedError: /container "node:26" must be pinned with @sha256:/,
    },
    {
      name: "rejects unpinned service container in a flow mapping",
      overrides: {
        workflow: DEFAULT_WORKFLOW.replace(
          "    steps:",
          "    services: { redis: { image: redis:7 } }\n    steps:",
        ),
      },
      expectedError: /container image "redis:7" must be pinned with @sha256:/,
    },
    {
      name: "passes digest-pinned job and service containers",
      overrides: {
        workflow: DEFAULT_WORKFLOW.replace(
          "    steps:",
          `    container: node:26@sha256:${VALID_DIGEST}\n    services: { redis: { image: redis:7@sha256:${VALID_DIGEST} } }\n    steps:`,
        ),
      },
    },
    {
      name: "allows image values passed as action inputs",
      overrides: {
        workflow: DEFAULT_WORKFLOW.replace(
          `      - uses: actions/checkout@${VALID_COMMIT_SHA}`,
          `      - uses: example/image-action@${VALID_COMMIT_SHA}\n        with: { image: node:26 }`,
        ),
      },
    },
    {
      name: "rejects unpinned Dockerfile FROM",
      overrides: {
        dockerfile: "FROM ubuntu:24.04\nRUN npm install -g --ignore-scripts npm@11.21.0\n",
        platformConfig: 'export default { ubuntuContainerBaseImage: "ubuntu:24.04" };\n',
      },
      expectedError: /external FROM image "ubuntu:24\.04" must be pinned with @sha256:/,
    },
    {
      name: "rejects unpinned Dockerfile COPY source image",
      overrides: {
        dockerfile: `${DEFAULT_DOCKERFILE}COPY --from=busybox:latest /bin/sh /bin/sh\n`,
      },
      expectedError: /external COPY --from image "busybox:latest" must be pinned with @sha256:/,
    },
    {
      name: "rejects missing --ignore-scripts in Dockerfile npm install",
      overrides: {
        dockerfile: `FROM ${VALID_BASE_IMAGE}\nRUN npm install -g npm@11.21.0\n`,
      },
      expectedError: /Dockerfile npm install must pass --ignore-scripts/,
    },
    {
      name: "rejects npm install using latest even if another command mentions the pin",
      overrides: {
        dockerfile: `FROM ${VALID_BASE_IMAGE}\nRUN echo npm@11.21.0 && npm install -g --ignore-scripts npm@latest\n`,
      },
      expectedError: /Dockerfile npm install has invalid "npm@latest"; expected "npm@11\.21\.0"/,
    },
    {
      name: "catches unpinned npm install inside nested sh -eu -c via unbash",
      overrides: {
        dockerfile: `FROM ${VALID_BASE_IMAGE}\nRUN sh -eu -c "npm install -g npm@11.21.0"\n`,
      },
      expectedError: /Dockerfile npm install must pass --ignore-scripts/,
    },
    {
      name: "fails closed on unparseable shell syntax in Dockerfile RUN",
      overrides: {
        dockerfile: `FROM ${VALID_BASE_IMAGE}\nRUN echo "unterminated\nRUN npm install -g --ignore-scripts npm@11.21.0\n`,
      },
      expectedError: /Dockerfile RUN shell parse error:/,
    },
  ];

  for (const scenario of cases) {
    await t.test(scenario.name, async () => {
      const caseRoot = join(root, scenario.name.replaceAll(/[^a-z0-9]+/gi, "-"));
      await writePinFixture(caseRoot, scenario.overrides);
      const result = runNodeScript(CHECK_PINS_SCRIPT, ["--root", caseRoot]);
      if (scenario.expectedError === undefined) {
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stderr, "");
      } else {
        assert.equal(result.status, 1, `expected failure for ${scenario.name}`);
        assert.match(result.stderr, scenario.expectedError);
      }
    });
  }

  await t.test("passes on the real repository root", () => {
    const repoResult = runNodeScript(CHECK_PINS_SCRIPT, ["--root", REPO_ROOT]);
    assert.equal(repoResult.status, 0, repoResult.stderr);
    assert.equal(repoResult.stderr, "");
  });

  await t.test("CLI scripts parse --help and reject unknown flags via node:util parseArgs", () => {
    for (const rel of [
      "scripts/check-pins.mjs",
      "scripts/release-qualification.mjs",
      "scripts/oracle-real-smoke.mjs",
      "scripts/platform-smoke.mjs",
    ]) {
      const scriptPath = join(REPO_ROOT, rel);
      const help = runNodeScript(scriptPath, ["--help"]);
      assert.equal(help.status, 0, `${rel} --help failed: ${help.stderr}`);
      assert.match(help.stdout, /Usage:/);
      const bad = runNodeScript(scriptPath, ["--definitely-unknown-flag"]);
      assert.equal(bad.status, 1, `${rel} should reject unknown flag`);
      assert.match(bad.stderr, /Unknown option|unknown argument/i);
    }
  });
});

await test("scripts/check-pins.mjs rejects unsupported workflow shapes", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-pins-shapes-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cases = [
    ["[name, ci]", /:1: workflow root must be a YAML mapping/],
    ["name: ci", /:1: workflow must declare jobs/],
    ["name: ci\njobs: scalar", /:2: jobs must be a YAML mapping/],
    ["jobs:\n  build: scalar", /:2: job "build" must be a YAML mapping/],
    ["jobs: { build: { uses: {} } }", /:1: uses value must be a string scalar/],
    ["jobs:\n  build:\n    steps: {}", /:3: steps must be a YAML sequence/],
    ["jobs:\n  build:\n    steps:\n      - scalar", /:4: step must be a YAML mapping/],
    ["jobs: { build: { steps: [{ uses: [] }] } }", /:1: uses value must be a string scalar/],
    [
      "jobs: { build: { container: [] } }",
      /:1: container must be a pinned image string or mapping/,
    ],
    ["jobs: { build: { container: {} } }", /:1: container mapping must declare a pinned image/],
    [
      "jobs: { build: { container: { image: [] } } }",
      /:1: container\.image must be a string scalar/,
    ],
    ["jobs: { build: { services: [] } }", /:1: services must be a YAML mapping/],
    [
      "jobs: { build: { services: { db: [] } } }",
      /:1: service "db" must be a pinned image string or mapping/,
    ],
    [
      "jobs: { build: { services: { db: { image: [] } } } }",
      /:1: service "db"\.image must be a string scalar/,
    ],
  ] as const;

  for (const [workflow, expectedError] of cases) {
    await t.test(workflow, async () => {
      await writePinFixture(root, { workflow: `${workflow}\n` });
      const result = runNodeScript(CHECK_PINS_SCRIPT, ["--root", root]);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, expectedError);
    });
  }
});

await test("shared automation checkouts use the same revision as the release workflows", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-checkout-pins-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const other = "c".repeat(40);
  for (const [repository, ref, valid] of [
    ["fitchmultz/.github", "${{ needs.plan.outputs.automation-ref }}", true],
    ["FitchMultz/.GitHub", VALID_COMMIT_SHA, true],
    ["fitchmultz/.github", `" ${VALID_COMMIT_SHA} "`, true],
    ["fitchmultz/.github", `"\\u00a0${VALID_COMMIT_SHA}"`, false],
    ["fitchmultz/.github", other, false],
    ["FitchMultz/.GitHub", other, false],
    ['"  FitchMultz/.GitHub  "', other, false],
    ["fitchmultz/.github", "main", false],
    ["fitchmultz/.github", "${{ needs.plan.outputs.source }}", false],
    ["fitchmultz/.github", undefined, false],
    ["fitchmultz/pi-oracle", "${{ needs.plan.outputs.source }}", true],
  ] as const) {
    const workflow = DEFAULT_WORKFLOW.replace(
      `- uses: actions/checkout@${VALID_COMMIT_SHA}`,
      [
        `- uses: actions/checkout@${other}`,
        "        with:",
        `          Repository: ${repository}`,
        ...(ref === undefined ? [] : [`          Ref: ${ref}`]),
      ].join("\n"),
    );
    await writePinFixture(root, { workflow });
    const result = runNodeScript(CHECK_PINS_SCRIPT, ["--root", root]);
    assert.equal(result.status, valid ? 0 : 1, `${repository}@${String(ref)}: ${result.stderr}`);
    if (!valid) {
      assert.match(result.stderr, /automation/i);
    }
  }
});

await test("release qualification checks the automation destination and unresolved repository inputs", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-checkout-owner-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writePinFixture(root);
  const file = join(root, ".github", "workflows", "npm-release.yml");
  for (const [repository, path] of [
    ["${{ github.repository_owner }}/.github", "automation"],
    ["${{ github.repository_owner }}/.github", "${{ env.CHECKOUT_DIR }}"],
    ["another/repository", "${{ env.CHECKOUT_DIR }}"],
    ["another/repository", "./automation/"],
  ] as const) {
    await writeFile(
      file,
      [
        "jobs:",
        "  qualification:",
        "    steps:",
        `      - uses: actions/checkout@${VALID_COMMIT_SHA}`,
        "        with:",
        `          Repository: ${repository}`,
        "          Ref: main",
        `          path: ${path}`,
      ].join("\n"),
    );
    const result = runNodeScript(CHECK_PINS_SCRIPT, ["--root", root]);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /npm-release\.yml:7: .*automation checkout ref/);
  }
});

await test("scripts/check-pins.mjs rejects split release automation pins across workflows", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-pins-alignment-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writePinFixture(root);
  const differentCommit = "c".repeat(40);
  await writeFile(
    join(root, ".github", "workflows", "npm-release.yml"),
    [
      "jobs:",
      "  compatibility:",
      `    uses: fitchmultz/.github/.github/workflows/pi-compatibility.yml@${differentCommit}`,
      "  publish:",
      "    steps:",
      `      - uses: fitchmultz/.github/.github/actions/npm-publish@${differentCommit}`,
      "  checks:",
      "    uses: ./.github/workflows/pi-compatibility.yml",
      `    with: { AUTOMATION-REF: ${differentCommit} }`,
      "  prepare:",
      `    uses: fitchmultz/.github/.github/workflows/npm-release-prepare.yml@${VALID_COMMIT_SHA}`,
      `    with: { automation-ref: ${differentCommit} }`,
      "",
    ].join("\n"),
  );

  const result = runNodeScript(CHECK_PINS_SCRIPT, ["--root", root]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /npm-release\.yml:3: .*does not match.*ci\.yml:9/);
  assert.match(result.stderr, /npm-release\.yml:6: .*does not match.*ci\.yml:9/);
  assert.match(result.stderr, /npm-release\.yml:9: .*does not match.*ci\.yml:9/);
  assert.match(result.stderr, /npm-release\.yml:12: .*does not match.*ci\.yml:9/);
});

interface QualificationFixturePaths {
  automationDir: string;
  candidateDir: string;
  forkDir: string;
  extensionDir: string;
  evidenceRoot: string;
  tempRoot: string;
  logPath: string;
  tarballPath: string;
}

async function createQualificationFixture(root: string): Promise<QualificationFixturePaths> {
  const automationDir = join(root, "automation");
  const candidateDir = join(root, "candidate");
  const forkDir = join(root, "fork");
  const extensionDir = join(root, "extension");
  const evidenceRoot = join(root, "evidence");
  const tempRoot = join(root, "temp");
  const logPath = join(root, "runs.jsonl");
  const tarballName = "pi-oracle-0.0.0-test.tgz";
  const tarballPath = join(candidateDir, tarballName);

  await mkdir(join(automationDir, "scripts"), { recursive: true });
  await mkdir(candidateDir, { recursive: true });
  await mkdir(forkDir, { recursive: true });
  await mkdir(join(extensionDir, "scripts"), { recursive: true });
  await mkdir(tempRoot, { recursive: true });

  await writeFile(
    join(automationDir, "scripts", "workspace.mjs"),
    `import { mkdirSync } from "node:fs";

export function isolatedEnvironment(dir) {
  mkdirSync(dir, { recursive: true });
  return {
    STUB_LOG_PATH: process.env["STUB_LOG_PATH"],
    STUB_FAIL_FLAVOR: process.env["STUB_FAIL_FLAVOR"],
  };
}
`,
  );

  await writeFile(
    join(automationDir, "scripts", "hosts.mjs"),
    `import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export async function prepareHost(dir, flavor, target, env) {
  mkdirSync(dir, { recursive: true });
  appendFileSync(env["STUB_LOG_PATH"], JSON.stringify({ flavor, target, dir }) + "\\n");
  if (flavor === "official") {
    return { cli: join(dir, "pi-official"), version: target, packageDir: join(dir, "pkg") };
  }
  return {
    cli: join(dir, "pi-fork"),
    version: "1.12.0-fork",
    packageDir: target,
    provenance: { ref: process.env["STUB_FORK_PROVENANCE_REF"] },
  };
}
`,
  );

  await writeFile(
    join(extensionDir, "scripts", "oracle-real-smoke.mjs"),
    `import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const artifactRoot = process.env["PI_ORACLE_REAL_TEST_ARTIFACT_ROOT"];
const flavor = basename(artifactRoot);
const runDir = join(artifactRoot, "run-01");
for (const file of [
  "packed-install/pi-project/dep.js",
  "packed-install/pack/candidate.tgz",
  "agent1/auth.json",
  "sessions1/s.jsonl",
  "jobs1/j.json",
]) {
  const path = join(runDir, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "heavy");
}
writeFileSync(join(runDir, "summary.json"), JSON.stringify({ flavor }));
appendFileSync(
  process.env["STUB_LOG_PATH"],
  JSON.stringify({
    flavor,
    cli: process.env["PI_HOST_CLI"],
    version: process.env["PI_COMPAT_EXPECTED_VERSION"],
    packageDir: process.env["PI_PACKAGE_DIR"],
    tarball: process.env["PI_ORACLE_RELEASE_TARBALL"],
    sha256: process.env["PI_ORACLE_RELEASE_SHA256"],
    cwd: process.cwd(),
    args: process.argv.slice(2),
  }) + "\\n",
);
if (process.env["STUB_FAIL_FLAVOR"] === flavor) {
  process.exit(1);
}
`,
  );

  await writeFile(
    join(candidateDir, "release.json"),
    JSON.stringify({ filename: tarballName, sha256: VALID_DIGEST }),
  );
  await writeFile(tarballPath, "stub-tarball");
  await writeFile(join(forkDir, "package.json"), "{}");

  return {
    automationDir,
    candidateDir,
    forkDir,
    extensionDir,
    evidenceRoot,
    tempRoot,
    logPath,
    tarballPath,
  };
}

function runQualification(
  fixture: QualificationFixturePaths,
  options: { provenanceRef?: string; failFlavor?: "official" | "fork" } = {},
) {
  return runNodeScript(
    RELEASE_QUAL_SCRIPT,
    [
      "--automation-dir",
      fixture.automationDir,
      "--candidate-dir",
      fixture.candidateDir,
      "--fork-dir",
      fixture.forkDir,
      "--extension-dir",
      fixture.extensionDir,
      "--evidence-root",
      fixture.evidenceRoot,
      "--official-version",
      "1.12.0",
      "--fork-ref",
      VALID_COMMIT_SHA,
      "--temp-root",
      fixture.tempRoot,
    ],
    {
      env: {
        ...process.env,
        STUB_LOG_PATH: fixture.logPath,
        STUB_FORK_PROVENANCE_REF: options.provenanceRef ?? VALID_COMMIT_SHA,
        STUB_FAIL_FLAVOR: options.failFlavor ?? "",
      },
    },
  );
}

async function readQualificationLog(logPath: string) {
  return (await readFile(logPath, "utf8")).trim().split("\n").map(parseRecord);
}

async function managedEvidenceDir(evidenceRoot: string): Promise<string> {
  const entries = await readdir(evidenceRoot, { withFileTypes: true });
  const managed = entries.filter((entry) => entry.isDirectory() && entry.name.startsWith("qual-"));
  assert.equal(managed.length, 1, "expected one managed qualification directory");
  const [entry] = managed;
  assert.ok(entry);
  return join(evidenceRoot, entry.name);
}

await test("scripts/release-qualification.mjs runs both hosts, prunes managed evidence, checks forkRef, and cleans scratch", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-rel-qual-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  await t.test(
    "runs both hosts with the candidate package and preserves caller evidence",
    async () => {
      const fixtureRoot = join(root, "pass");
      const fixture = await createQualificationFixture(fixtureRoot);
      const sentinelPath = join(fixture.evidenceRoot, "sentinel.txt");
      await mkdir(fixture.evidenceRoot);
      await writeFile(sentinelPath, "keep caller evidence\n");

      const result = runQualification(fixture);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(await readFile(sentinelPath, "utf8"), "keep caller evidence\n");
      const evidenceDir = await managedEvidenceDir(fixture.evidenceRoot);
      const cwd = await realpath(fixture.extensionDir);
      const lines = await readQualificationLog(fixture.logPath);
      assert.equal(lines.length, 4);
      for (const [index, flavor] of ["official", "fork"].entries()) {
        const prepared = lines[index * 2];
        const hostDir = prepared?.["dir"];
        assert.ok(typeof hostDir === "string");
        const official = flavor === "official";
        assert.deepEqual(prepared, {
          flavor,
          target: official ? "1.12.0" : fixture.forkDir,
          dir: hostDir,
        });
        assert.deepEqual(lines[index * 2 + 1], {
          flavor,
          cli: join(hostDir, `pi-${flavor}`),
          version: official ? "1.12.0" : "1.12.0-fork",
          packageDir: official ? join(hostDir, "pkg") : fixture.forkDir,
          tarball: fixture.tarballPath,
          sha256: VALID_DIGEST,
          cwd,
          args: ["run", "--mode", "packed"],
        });

        const runDir = join(evidenceDir, flavor, "run-01");
        assert.deepEqual(parseRecord(await readFile(join(runDir, "summary.json"), "utf8")), {
          flavor,
        });
        for (const pruned of [
          join(runDir, "packed-install", "pi-project"),
          join(runDir, "packed-install", "pack"),
          join(runDir, "agent1"),
          join(runDir, "sessions1"),
          join(runDir, "jobs1"),
        ]) {
          assert.equal(existsSync(pruned), false, `${pruned} should be pruned`);
        }
      }
      assert.deepEqual(await readdir(fixture.tempRoot), []);
    },
  );

  await t.test("fails closed on forkRef mismatch and removes scratch dir", async () => {
    const fixtureRoot = join(root, "fork-ref-mismatch");
    const fixture = await createQualificationFixture(fixtureRoot);
    const result = runQualification(fixture, { provenanceRef: "c".repeat(40) });
    assert.equal(result.status, 1, result.stderr);
    const lines = await readQualificationLog(fixture.logPath);
    assert.deepEqual(
      lines.filter((entry) => !("target" in entry)).map((entry) => entry["flavor"]),
      ["official"],
    );
    const runDir = join(await managedEvidenceDir(fixture.evidenceRoot), "official", "run-01");
    assert.equal(existsSync(join(runDir, "summary.json")), true);
    assert.equal(existsSync(join(runDir, "packed-install", "pi-project")), false);
    assert.deepEqual(await readdir(fixture.tempRoot), []);
  });

  await t.test("cleans scratch dir and prunes evidence when the smoke child fails", async () => {
    const fixtureRoot = join(root, "smoke-fails");
    const fixture = await createQualificationFixture(fixtureRoot);
    const result = runQualification(fixture, { failFlavor: "fork" });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /Qualification smoke failed for fork host \(exited with code 1\)/);
    const runDir = join(await managedEvidenceDir(fixture.evidenceRoot), "fork", "run-01");
    assert.equal(existsSync(join(runDir, "summary.json")), true);
    assert.equal(existsSync(join(runDir, "agent1")), false);
    assert.deepEqual(await readdir(fixture.tempRoot), []);
  });
});

interface WaiverOverrides {
  rule?: string;
  scope?: string;
  expiresOn?: string;
  removalCommand?: string;
  decisionRef?: string;
  decidedBy?: string;
  program?: string;
  standardUrl?: string;
  sizeOverridePath?: string;
}

function buildStandardsRecord(waiver: WaiverOverrides = {}) {
  return {
    $schema: "https://fitchhub.com/standards/waivers.schema.json",
    standards: [
      {
        slug: "agent-baseline",
        version: "v1.9",
        url: waiver.standardUrl ?? "https://fitchhub.com/standards/agent-baseline/v1.9.md",
      },
    ],
    waivers: [
      {
        id: "test-waiver",
        rule: waiver.rule ?? "agent-baseline:test-rule",
        scope: waiver.scope ?? "tracked.txt",
        approvedBy: "test-suite",
        ...(waiver.decisionRef === undefined ? {} : { decisionRef: waiver.decisionRef }),
        ...(waiver.decidedBy === undefined ? {} : { decidedBy: waiver.decidedBy }),
        ...(waiver.program === undefined ? {} : { program: waiver.program }),
        approvedAt: "2026-12-30",
        expiresOn: waiver.expiresOn ?? "2027-06-30",
        reason: "Regression fixture waiver.",
        compensatingCheck: "Verified by unit test.",
        removalCommand: waiver.removalCommand ?? "exit 1",
      },
    ],
    sizeOverrides:
      waiver.sizeOverridePath === undefined
        ? []
        : [{ path: waiver.sizeOverridePath, maxBytes: 100_000, reason: "Size override fixture." }],
  };
}

await test("tools/check-waivers.mjs enforces expiry, tracked scope, and removalCommand exit codes", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-waivers-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const repoDir = join(root, "repo");
  await mkdir(repoDir, { recursive: true });
  const gitInit = spawnSync("git", ["init", "-q"], { cwd: repoDir, encoding: "utf8" });
  assert.equal(gitInit.status, 0, gitInit.stderr);
  await writeFile(join(repoDir, "tracked.txt"), "tracked\n");
  await writeFile(join(repoDir, "untracked.txt"), "untracked\n");
  await mkdir(join(repoDir, ".github", "workflows"), { recursive: true });
  await writeFile(join(repoDir, ".github", "workflows", "ci.yml"), "name: ci\n");
  await writeFile(join(repoDir, ".github", "workflows", "untracked.yml"), "name: untracked\n");
  const gitAdd = spawnSync("git", ["add", "tracked.txt", ".github/workflows/ci.yml"], {
    cwd: repoDir,
    encoding: "utf8",
  });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);

  const recordPath = join(root, "standards-record.json");
  await writeFile(
    recordPath,
    JSON.stringify(buildStandardsRecord({ sizeOverridePath: "tracked.txt" })),
  );
  const active = runNodeScript(CHECK_WAIVERS_SCRIPT, [
    "--root",
    repoDir,
    "--file",
    recordPath,
    "--today",
    "2026-12-30",
    "--probe",
  ]);
  assert.equal(active.status, 0, active.stderr);
  assert.equal(active.stderr, "");

  await t.test("rejects expired waiver", () => {
    const expired = runNodeScript(CHECK_WAIVERS_SCRIPT, [
      "--root",
      repoDir,
      "--file",
      recordPath,
      "--today",
      "2027-07-01",
    ]);
    assert.equal(expired.status, 1);
    assert.match(expired.stderr, /Waiver test-waiver expired on 2027-06-30/);
  });

  await t.test("rejects untracked scope", async () => {
    const badScopePath = join(root, "untracked-scope.json");
    await writeFile(badScopePath, JSON.stringify(buildStandardsRecord({ scope: "untracked.txt" })));
    const result = runNodeScript(CHECK_WAIVERS_SCRIPT, [
      "--root",
      repoDir,
      "--file",
      badScopePath,
      "--today",
      "2026-12-30",
    ]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /stale\/orphaned.*matches zero tracked files/);
  });

  await t.test("rejects a size override for an untracked file", async () => {
    const untrackedOverridePath = join(root, "untracked-override.json");
    await writeFile(
      untrackedOverridePath,
      JSON.stringify(buildStandardsRecord({ sizeOverridePath: "untracked.txt" })),
    );
    const result = runNodeScript(CHECK_WAIVERS_SCRIPT, [
      "--root",
      repoDir,
      "--file",
      untrackedOverridePath,
      "--today",
      "2026-12-30",
    ]);
    assert.equal(result.status, 1, result.stderr);
    assert.match(
      result.stderr,
      /sizeOverrides\[0\]\.path: "untracked\.txt" is not a Git-tracked file/,
    );
  });

  await t.test("rejects a standards URL without the literal https:// prefix", async () => {
    const badUrlPath = join(root, "bad-url.json");
    await writeFile(
      badUrlPath,
      JSON.stringify(
        buildStandardsRecord({
          standardUrl: "https:fitchhub.com/standards/agent-baseline/v1.8.md",
        }),
      ),
    );
    const result = runNodeScript(CHECK_WAIVERS_SCRIPT, [
      "--root",
      repoDir,
      "--file",
      badUrlPath,
      "--today",
      "2026-12-30",
    ]);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /standards\[0\]\.url: must be a valid https:\/\/ URL/);
  });

  await t.test("fails on stale removalCommand exiting 0", async () => {
    const staleCmdPath = join(root, "stale-cmd.json");
    await writeFile(
      staleCmdPath,
      JSON.stringify(buildStandardsRecord({ removalCommand: "exit 0" })),
    );
    const result = runNodeScript(CHECK_WAIVERS_SCRIPT, [
      "--root",
      repoDir,
      "--file",
      staleCmdPath,
      "--today",
      "2026-12-30",
      "--probe",
    ]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Waiver test-waiver is stale: removalCommand exited 0/);
  });

  await t.test("fails on broken removalCommand exiting 2", async () => {
    const brokenCmdPath = join(root, "broken-cmd.json");
    await writeFile(
      brokenCmdPath,
      JSON.stringify(buildStandardsRecord({ removalCommand: "exit 2" })),
    );
    const result = runNodeScript(CHECK_WAIVERS_SCRIPT, [
      "--root",
      repoDir,
      "--file",
      brokenCmdPath,
      "--today",
      "2026-12-30",
      "--probe",
    ]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /broken removalCommand exited 2; expected exit 1 while active/);
  });

  const runWaiverCase = async (name: string, overrides: WaiverOverrides) => {
    const filePath = join(root, `${name}.json`);
    await writeFile(filePath, JSON.stringify(buildStandardsRecord(overrides)));
    return runNodeScript(CHECK_WAIVERS_SCRIPT, [
      "--root",
      repoDir,
      "--file",
      filePath,
      "--today",
      "2026-12-30",
    ]);
  };

  await t.test("enforces exact workflow scope for agent-baseline/workflow-pin", async () => {
    const dirResult = await runWaiverCase("wf-dir", {
      rule: "agent-baseline/workflow-pin",
      scope: ".github/workflows",
    });
    assert.equal(dirResult.status, 1, dirResult.stderr);
    assert.match(dirResult.stderr, /agent-baseline\/workflow-pin requires an exact/);

    const untrackedResult = await runWaiverCase("wf-untracked", {
      rule: "agent-baseline/workflow-pin",
      scope: ".github/workflows/untracked.yml",
    });
    assert.equal(untrackedResult.status, 1, untrackedResult.stderr);
    assert.match(untrackedResult.stderr, /stale\/orphaned.*is not a Git-tracked workflow file/);

    const validResult = await runWaiverCase("wf-valid", {
      rule: "agent-baseline/workflow-pin",
      scope: ".github/workflows/ci.yml",
    });
    assert.equal(validResult.status, 0, validResult.stderr);
    assert.equal(validResult.stderr, "");
  });

  await t.test("enforces decisionRef with decidedBy and accepts delegate metadata", async () => {
    const missingResult = await runWaiverCase("delegate-missing-ref", { decidedBy: "fleet-lead" });
    assert.equal(missingResult.status, 1, missingResult.stderr);
    assert.match(missingResult.stderr, /decisionRef: required when decidedBy is present/);

    const validResult = await runWaiverCase("delegate-valid", {
      decidedBy: "fleet-lead",
      decisionRef: "DEC-2026-001",
      program: "generated-consumer",
    });
    assert.equal(validResult.status, 0, validResult.stderr);
    assert.equal(validResult.stderr, "");
  });

  await t.test("passes on the real repository standards record", () => {
    const result = runNodeScript(CHECK_WAIVERS_SCRIPT, ["--root", REPO_ROOT, "--probe"]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
  });
});

await test("tools/check-size.sh enforces 48 KiB ceiling on Dockerfile.ubuntu", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oracle-size-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const dockerfileDir = join(root, "scripts", "platform-smoke");
  const dockerfilePath = join(dockerfileDir, "Dockerfile.ubuntu");
  await mkdir(dockerfileDir, { recursive: true });
  assert.equal(spawnSync("git", ["init", "-q"], { cwd: root, encoding: "utf8" }).status, 0);

  const checkSizeScript = join(REPO_ROOT, "tools", "check-size.sh");
  const runCheckSize = () =>
    spawnSync("sh", [checkSizeScript, "--root", root], { encoding: "utf8" });

  await writeFile(dockerfilePath, `${"#".repeat(49_151)}\n`);
  assert.equal(runCheckSize().status, 0);

  await writeFile(dockerfilePath, `${"#".repeat(49_152)}\n`);
  const over = runCheckSize();
  assert.equal(over.status, 1, over.stderr);
  assert.match(
    over.stderr,
    /scripts\/platform-smoke\/Dockerfile\.ubuntu: 49153 bytes \(limit 49152\)/,
  );

  await writeFile(
    join(root, ".gitattributes"),
    "scripts/platform-smoke/Dockerfile.ubuntu size-exempt=yEs\n",
  );
  assert.equal(runCheckSize().status, 0);
});

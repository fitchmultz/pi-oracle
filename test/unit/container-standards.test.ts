import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { testDir } from "../support.ts";

const DOCKERFILE = "scripts/platform-smoke/Dockerfile.ubuntu";

await test("checks Dockerfile images and the actual npm commands, including nested shells", async (t) => {
  const root = await testDir(t, "oracle-container-pins-");
  const npm = "npm@11.21.0";
  const digest = "b".repeat(64);
  const base = `ubuntu:24.04@sha256:${digest}`;
  const lines = [
    "FROM ubuntu:24.04 AS unpinned",
    `FROM ${base}`,
    "COPY --from=busybox:latest /bin/sh /bin/sh",
    `RUN npm install -g --ignore-scripts ${npm}`,
    `RUN echo ${npm} && npm install -g --ignore-scripts npm@latest`,
    `RUN sh -eu -c "npm install -g ${npm}"`,
    'RUN echo "unterminated',
    "",
  ];
  await mkdir(join(root, ".github/workflows"), { recursive: true });
  await mkdir(join(root, "scripts/platform-smoke"), { recursive: true });
  await writeFile(join(root, ".github/workflows/ci.yml"), "jobs: { build: {} }\n");
  await writeFile(join(root, "package.json"), JSON.stringify({ packageManager: npm }));
  await writeFile(join(root, DOCKERFILE), lines.join("\n"));
  await writeFile(
    join(root, "platform-smoke.config.mjs"),
    `export default { ubuntuContainerBaseImage: "${base}" };\n`,
  );

  const script = fileURLToPath(new URL("../../scripts/check-pins.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [script, "--root", root], { encoding: "utf8" });
  assert.equal(result.status, 1, result.stderr);
  for (const failure of [
    /FROM image "ubuntu:24\.04".*@sha256:/,
    /COPY --from image "busybox:latest".*@sha256:/,
    /npm install.*invalid "npm@latest"/,
    /npm install must pass --ignore-scripts/,
    /Dockerfile RUN shell parse error/,
  ]) {
    assert.match(result.stderr, failure);
  }
});

await test("the Ubuntu Dockerfile size limit respects explicit Git exemptions", async (t) => {
  const root = await testDir(t, "oracle-container-size-");
  const dockerfile = join(root, DOCKERFILE);
  await mkdir(join(root, "scripts/platform-smoke"), { recursive: true });
  const git = spawnSync("git", ["init", "-q"], { cwd: root, encoding: "utf8" });
  assert.equal(git.status, 0, git.stderr);
  const script = fileURLToPath(new URL("../../tools/check-size.sh", import.meta.url));
  const check = () => spawnSync("sh", [script, "--root", root], { encoding: "utf8" });
  const limit = 48 * 1024;

  await writeFile(dockerfile, `${"#".repeat(limit - 1)}\n`);
  const boundary = check();
  assert.equal(boundary.status, 0, boundary.stderr);
  await writeFile(dockerfile, `${"#".repeat(limit)}\n`);
  const over = check();
  assert.equal(over.status, 1, over.stderr);
  assert.match(over.stderr, /Dockerfile\.ubuntu:.*bytes/);
  await writeFile(join(root, ".gitattributes"), `${DOCKERFILE} size-exempt=yEs\n`);
  const exempt = check();
  assert.equal(exempt.status, 0, exempt.stderr);
});

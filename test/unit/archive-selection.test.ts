import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { gunzipSync, zstdDecompressSync } from "node:zlib";
import { unpackTar } from "modern-tar";
import { createContextArchive, isExcludedRelativePath } from "../../extensions/oracle/archive.ts";
import { testDir } from "../support.ts";

await test("archive packs tar.zst and tar.gz, respects outer and nested .gitignore, excludes secrets, and enforces root containment", async (t) => {
  const root = await testDir(t, "oracle-arc-test-");
  const repoDir = join(root, "repo");
  const outsideDir = join(root, "outside");
  const outDir = join(root, "out");
  await mkdir(join(repoDir, "src"), { recursive: true });
  await mkdir(join(repoDir, "secrets"), { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: repoDir });
  await writeFile(join(repoDir, ".gitignore"), "ignored-dir/\nignored-checkout/\n*.log\n");
  await mkdir(join(repoDir, "ignored-dir"), { recursive: true });
  await writeFile(join(repoDir, "ignored-dir", "junk.txt"), "should not be archived");
  await mkdir(join(repoDir, "ignored-checkout"), { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: join(repoDir, "ignored-checkout") });
  await writeFile(join(repoDir, "ignored-checkout", "ignored.txt"), "ignored by outer checkout");
  await symlink("ignored-checkout/ignored.txt", join(repoDir, "outer-ignored.txt"));
  await symlink(".", join(repoDir, "loop"));
  await writeFile(join(repoDir, "debug.log"), "ignored log");
  await writeFile(join(repoDir, "src", "app.ts"), "export const answer = 42;\n");
  await writeFile(join(repoDir, ".env"), "SECRET=123\n");
  await writeFile(join(repoDir, ".env.example"), "SECRET=\n");
  await writeFile(join(repoDir, "secrets", "token.txt"), "topsecret\n");
  await writeFile(join(repoDir, ".pypirc"), "password=secret\n");
  await writeFile(join(repoDir, ".scratchpad.md"), "private notes\n");
  await writeFile(join(repoDir, "deploy.tfstate"), "{}\n");
  await mkdir(join(repoDir, ".pi"), { recursive: true });
  await writeFile(join(repoDir, ".pi", "oracle.json"), "{}\n");
  await mkdir(join(repoDir, ".oracle-context"), { recursive: true });
  await writeFile(join(repoDir, ".oracle-context", "context.md"), "legacy agent notes\n");
  await mkdir(join(repoDir, ".artifacts"), { recursive: true });
  await writeFile(join(repoDir, ".artifacts", "shot.png"), "png\n");
  await mkdir(join(repoDir, ".crabbox"), { recursive: true });
  await writeFile(join(repoDir, ".crabbox", "token.json"), "{}\n");
  await mkdir(join(repoDir, ".terraform"), { recursive: true });
  await writeFile(join(repoDir, ".terraform", "terraform.tfstate"), "{}\n");

  // Nested git repo with its own .gitignore and in-root directory symlink.
  await mkdir(join(repoDir, "vendor", "lib"), { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: join(repoDir, "vendor", "lib") });
  await writeFile(join(repoDir, "vendor", "lib", ".gitignore"), "*.secret\n");
  await writeFile(join(repoDir, "vendor", "lib", "fixture.secret"), "ignored by nested repo\n");
  await writeFile(join(repoDir, "vendor", "lib", "index.js"), "export const vendored = true;\n");
  await symlink(join(repoDir, "ignored-dir"), join(repoDir, "vendor", "lib", "data"));
  await symlink(
    join(repoDir, "ignored-dir", "junk.txt"),
    join(repoDir, "vendor", "lib", "leak.txt"),
  );
  await mkdir(join(repoDir, "shared-target"), { recursive: true });
  await writeFile(join(repoDir, "shared-target", "util.ts"), "export const u = 1;\n");
  await writeFile(join(repoDir, "shared-target", "nested.log"), "ignored inside symlinked dir\n");
  await symlink(join(repoDir, "shared-target"), join(repoDir, "linked-dir"));

  // Symlinks targeting excluded secret/state or gitignored paths inside root must be excluded.
  await symlink(join(repoDir, "secrets"), join(repoDir, "expose-secrets"));
  await symlink(join(repoDir, ".pi"), join(repoDir, "expose-pi"));
  await symlink(join(repoDir, ".oracle-context"), join(repoDir, "expose-oracle-context"));
  await symlink(join(repoDir, ".env"), join(repoDir, "expose-env.txt"));
  await symlink(join(repoDir, "ignored-dir"), join(repoDir, "public-ignored"));
  await symlink(join(repoDir, "ignored-dir", "junk.txt"), join(repoDir, "link-ignored.txt"));
  await symlink(join(repoDir, "debug.log"), join(repoDir, "link-debug.txt"));
  await writeFile(join(outsideDir, "host-secret.txt"), "escape!\n");

  assert.equal(isExcludedRelativePath(".env"), true);
  assert.equal(isExcludedRelativePath(".env.example"), false);
  assert.equal(isExcludedRelativePath("secrets/token.txt"), true);
  assert.equal(isExcludedRelativePath(".oracle-context/context.md"), true);
  assert.equal(isExcludedRelativePath("src/app.ts"), false);

  const zstOut = join(outDir, "context.tar.zst");
  const zstRes = await createContextArchive({
    cwd: repoDir,
    files: ["."],
    format: "tar.zst",
    maxBytes: 10 * 1024 * 1024,
    outputPath: zstOut,
  });
  assert.equal(zstRes.format, "tar.zst");
  for (const included of [
    "src/app.ts",
    ".env.example",
    "vendor/lib/index.js",
    "linked-dir/util.ts",
  ]) {
    assert.ok(zstRes.includedPaths.includes(included), `expected ${included}`);
  }
  for (const excluded of [
    ".env",
    "secrets/token.txt",
    ".pypirc",
    ".scratchpad.md",
    "deploy.tfstate",
    ".pi/oracle.json",
    ".oracle-context/context.md",
    ".artifacts/shot.png",
    ".crabbox/token.json",
    ".terraform/terraform.tfstate",
    "expose-secrets/token.txt",
    "expose-pi/oracle.json",
    "expose-oracle-context/context.md",
    "expose-env.txt",
    "public-ignored/junk.txt",
    "link-ignored.txt",
    "link-debug.txt",
    "linked-dir/nested.log",
    "vendor/lib/fixture.secret",
    "vendor/lib/data/junk.txt",
    "vendor/lib/leak.txt",
    "ignored-dir/junk.txt",
    "ignored-checkout/ignored.txt",
    "outer-ignored.txt",
    "debug.log",
  ]) {
    assert.ok(!zstRes.includedPaths.includes(excluded), `unexpected ${excluded}`);
  }
  assert.ok(
    !zstRes.includedPaths.some((path) => path.startsWith("loop/")),
    "root symlink loop must be skipped",
  );

  const zstEntries = await unpackTar(zstdDecompressSync(await readFile(zstOut)));
  const appEntry = zstEntries.find((entry) => entry.header.name === "src/app.ts");
  assert.ok(appEntry?.data);
  assert.equal(new TextDecoder().decode(appEntry.data), "export const answer = 42;\n");

  const nestedRes = await createContextArchive({
    cwd: repoDir,
    files: ["vendor/lib"],
    format: "tar.gz",
    maxBytes: 10 * 1024 * 1024,
    outputPath: join(outDir, "nested.tar.gz"),
  });
  assert.deepEqual(nestedRes.includedPaths, ["vendor/lib/.gitignore", "vendor/lib/index.js"]);

  await assert.rejects(
    () =>
      createContextArchive({
        cwd: repoDir,
        files: ["ignored-checkout"],
        format: "tar.gz",
        maxBytes: 10 * 1024 * 1024,
        outputPath: join(outDir, "ignored.tar.gz"),
      }),
    /No archivable files/,
  );

  const gzOut = join(outDir, "context.tar.gz");
  const gzRes = await createContextArchive({
    cwd: repoDir,
    files: ["src/app.ts", ".env", "./.env"],
    format: "tar.gz",
    maxBytes: 10 * 1024 * 1024,
    outputPath: gzOut,
  });
  assert.equal(gzRes.fileCount, 1);
  assert.equal(gzRes.excludedCount, 1, "duplicate explicit paths to .env count as one exclusion");
  const gzEntries = await unpackTar(gunzipSync(await readFile(gzOut)));
  assert.equal(gzEntries.length, 1);
  assert.equal(gzEntries[0]?.header.name, "src/app.ts");

  await symlink(join(outsideDir, "host-secret.txt"), join(repoDir, "escape-link.txt"));
  await assert.rejects(
    () =>
      createContextArchive({
        cwd: repoDir,
        files: ["."],
        format: "tar.gz",
        maxBytes: 10 * 1024 * 1024,
        outputPath: join(outDir, "escape.tar.gz"),
      }),
    /escapes project root/i,
  );
});

for (const git of [false, true]) {
  await test(`${git ? "Git" : "filesystem"} traversal skips cyclic and root symlinks but keeps directories with excluded file extensions`, async (t) => {
    const root = await testDir(t, "oracle-archive-links-");
    const src = join(root, "src");
    await mkdir(join(src, "foo.db"), { recursive: true });
    if (git) {
      execFileSync("git", ["init", "-q"], { cwd: root });
    }
    await writeFile(join(src, "foo.db", "index.ts"), "export {};\n");
    await writeFile(join(src, "cache.db"), "excluded database");
    await symlink("loop", join(src, "loop"));
    await symlink(".", join(root, "root-link"));

    const result = await createContextArchive({
      cwd: root,
      files: [".", "root-link"],
      format: "tar.gz",
      maxBytes: 4096,
      outputPath: join(root, "context.tar.gz"),
    });
    assert.deepEqual(result.includedPaths, ["src/foo.db/index.ts"]);
  });
}

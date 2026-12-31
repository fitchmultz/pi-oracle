import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs, { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  OracleArchiveTooLargeError,
  createContextArchive,
} from "../../extensions/oracle/archive.ts";
import { testDir } from "../support.ts";

await test("archive stops at the first oversized chunk, reports topDirectories, and removes failed output", async (t) => {
  const cwd = await testDir(t, "oracle-archive-limit-");
  const srcDir = join(cwd, "src");
  await mkdir(srcDir);
  const input = randomBytes(1024 * 1024);
  await writeFile(join(srcDir, "data.bin"), input);

  for (const format of ["tar.gz", "tar.zst"] as const) {
    const outputPath = join(cwd, `context.${format}`);
    const maxBytes = 32 * 1024;
    await assert.rejects(
      createContextArchive({ cwd, files: ["src/data.bin"], format, maxBytes, outputPath }),
      (error: unknown) => {
        assert.ok(error instanceof OracleArchiveTooLargeError);
        assert.equal(error.code, "archive_too_large");
        assert.ok(error.archiveBytes > maxBytes && error.archiveBytes < input.length);
        assert.ok(error.message.includes(`${error.archiveBytes} bytes, a lower bound`));
        assert.ok(error.topDirectories.some((entry) => entry.path === "src"));
        return true;
      },
    );
    assert.deepEqual(await readdir(cwd), ["src"]);
  }
});

await test("archive removes temporary output when rename fails", async (t) => {
  const cwd = await testDir(t, "oracle-archive-rename-");
  await writeFile(join(cwd, "input"), "context");
  const outputPath = join(cwd, "existing");
  await mkdir(outputPath);

  await assert.rejects(
    createContextArchive({ cwd, files: ["input"], format: "tar.gz", maxBytes: 4096, outputPath }),
    /EISDIR|EEXIST|EPERM/,
  );
  assert.deepEqual((await readdir(cwd)).sort(), ["existing", "input"]);
});

await test("archive rejects a selected file replaced by a directory before packing", async (t) => {
  await using cleanup = new AsyncDisposableStack();
  const root = await mkdtemp(join(tmpdir(), "oracle-archive-replaced-"));
  cleanup.defer(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "report.txt");
  const outDir = join(root, "out");
  await writeFile(file, "selected");

  // The output directory is created after selection and before modern-tar starts.
  const makeDirectory = fs.mkdir;
  t.mock.method(fs, "mkdir", async (path: Parameters<typeof mkdir>[0], ...rest: never[]) => {
    if (path === outDir) {
      await rm(file);
      await makeDirectory(file);
      await writeFile(join(file, ".env"), "excluded");
    }
    return makeDirectory(path, ...rest);
  });
  cleanup.defer(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  syncBuiltinESMExports();

  await assert.rejects(
    createContextArchive({
      cwd: root,
      files: ["."],
      format: "tar.gz",
      maxBytes: 1024 * 1024,
      outputPath: join(outDir, "context.tar.gz"),
    }),
    /no longer a regular file/,
  );
  assert.deepEqual(await readdir(outDir), []);
});

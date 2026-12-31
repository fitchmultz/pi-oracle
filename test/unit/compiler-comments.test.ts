import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { testDir } from "../support.ts";

await test("compiler comment lint catches directive bypasses but allows negative type tests", async (t) => {
  const dir = await testDir(t, "oracle-comments-");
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

  const cwd = fileURLToPath(new URL("../../", import.meta.url));
  const result = spawnSync(
    process.execPath,
    [join(cwd, "node_modules/oxlint/bin/oxlint"), "--format=unix", "-c", ".oxlintrc.json", dir],
    { cwd, encoding: "utf8" },
  );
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

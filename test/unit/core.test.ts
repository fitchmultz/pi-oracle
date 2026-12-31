import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { expectRecord, parseRecord } from "../support.ts";

await test("the README documents the package's supported Node engine range", async () => {
  const pkg = parseRecord(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
  const engines = pkg["engines"];
  expectRecord(engines);
  const nodeRange = engines["node"];
  assert.ok(typeof nodeRange === "string" && nodeRange.trim().length > 0, "missing engines.node");
  const readme = await readFile(new URL("../../README.md", import.meta.url), "utf8");
  const documentedRange = /^-\s+Node\.js `([^`]+)`$/m.exec(readme)?.[1];
  assert.equal(documentedRange, nodeRange);
});

await test("the host project has no unchecked TypeScript declaration files", async () => {
  // Crabbox runs from a source snapshot without Git metadata. Include dotfiles, too.
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const outputs = new Set([
    ".git",
    ".artifacts",
    ".crabbox",
    ".debug",
    ".platform-smoke-runs",
    ".pi",
    ".cueloop",
  ]);
  const pending = [root];
  for (const dir of pending) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (dir === root && outputs.has(entry.name)) {
        continue;
      }
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules") {
          pending.push(join(dir, entry.name));
        }
      } else {
        assert.doesNotMatch(join(dir, entry.name), /\.d\.[cm]?ts$/);
      }
    }
  }
});

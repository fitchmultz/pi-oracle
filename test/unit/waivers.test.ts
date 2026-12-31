import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { testDir } from "../support.ts";

const CHECK_WAIVERS = fileURLToPath(new URL("../../tools/check-waivers.mjs", import.meta.url));
const WORKFLOW = ".github/workflows/ci.yml";
const UNTRACKED_WORKFLOW = ".github/workflows/untracked.yml";
const TODAY = "2027-06-30";

function checkWaivers(root: string, ...args: string[]) {
  return spawnSync(process.execPath, [CHECK_WAIVERS, "--root", root, "--probe", ...args], {
    encoding: "utf8",
  });
}

function waiver(id: string, scope = "tracked.txt") {
  return {
    id,
    scope,
    rule: "agent-baseline/test-rule",
    approvedBy: "test-suite",
    approvedAt: "2026-12-30",
    expiresOn: TODAY,
    reason: "Regression fixture waiver.",
    compensatingCheck: "Verified by unit test.",
    removalCommand: "exit 1",
  };
}

await test("waiver gate enforces expiry, Git scope, delegation, and probe outcomes", async (t) => {
  const root = await testDir(t, "oracle-waivers-");
  const repo = join(root, "repo");
  const git = (args: string[]) => spawnSync("git", args, { cwd: repo, encoding: "utf8" });
  await mkdir(join(repo, ".github/workflows"), { recursive: true });
  const init = git(["init", "-q"]);
  assert.equal(init.status, 0, init.stderr);
  for (const file of [WORKFLOW, UNTRACKED_WORKFLOW, "tracked.txt", "untracked.txt"]) {
    await writeFile(join(repo, file), "fixture\n");
  }
  const add = git(["add", "tracked.txt", WORKFLOW]);
  assert.equal(add.status, 0, add.stderr);

  const rule = "agent-baseline/workflow-pin";
  const standard = {
    slug: "agent-baseline",
    version: "v1.9",
    url: "https://fitchhub.com/standards/agent-baseline/v1.9.md",
  };
  const sizeOverride = { path: "tracked.txt", maxBytes: 100_000, reason: "Fixture limit." };
  const record = join(root, "standards-record.json");
  await writeFile(
    record,
    JSON.stringify({
      standards: [standard],
      waivers: [
        {
          ...waiver("valid", WORKFLOW),
          rule,
          decidedBy: "fleet-lead",
          decisionRef: "DEC-1",
          program: "generated-consumer",
        },
      ],
      sizeOverrides: [sizeOverride],
    }),
  );
  const valid = checkWaivers(repo, "--file", record, "--today", TODAY);
  assert.equal(valid.status, 0, valid.stderr);

  await writeFile(
    record,
    JSON.stringify({
      standards: [{ ...standard, url: standard.url.replace("https://", "https:") }],
      waivers: [
        { ...waiver("expired"), expiresOn: "2027-06-29" },
        waiver("untracked", "untracked.txt"),
        { ...waiver("directory", ".github/workflows"), rule },
        { ...waiver("workflow", UNTRACKED_WORKFLOW), rule },
        { ...waiver("undocumented"), decidedBy: "fleet-lead" },
        { ...waiver("stale"), removalCommand: "exit 0" },
        { ...waiver("broken"), removalCommand: "exit 2" },
      ],
      sizeOverrides: [{ ...sizeOverride, path: "untracked.txt" }],
    }),
  );
  const invalid = checkWaivers(repo, "--file", record, "--today", TODAY);
  assert.equal(invalid.status, 1, invalid.stderr);
  for (const failure of [
    /must be a valid https:\/\/ URL/,
    /Waiver expired expired on 2027-06-29/,
    /untracked.*scope "untracked\.txt".*zero tracked files/,
    /workflow-pin requires an exact/,
    /untracked\.yml.*is not a Git-tracked workflow file/,
    /"untracked\.txt" is not a Git-tracked file/,
    /decisionRef: required when decidedBy is present/,
    /Waiver stale is stale: removalCommand exited 0/,
    /Waiver broken: broken removalCommand exited 2/,
  ]) {
    assert.match(invalid.stderr, failure);
  }
});

await test("the repository standards record passes the waiver gate", () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const result = checkWaivers(root);
  assert.equal(result.status, 0, result.stderr);
});

/**
 * Minimal assertion writer for platform smoke artifacts.
 */

import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { isRecord, readObject } from "./artifacts.mjs";
import { resolve } from "node:path";

/** @typedef {{id: string, fn: () => unknown, error?: string}} Check */
/** @typedef {{id: string, ok: boolean, error?: string}} CheckResult */

/**
 * @param {unknown} value
 * @returns {value is CheckResult}
 */
function isCheckResult(value) {
  return (
    isRecord(value) &&
    typeof value["id"] === "string" &&
    typeof value["ok"] === "boolean" &&
    (value["error"] === undefined || typeof value["error"] === "string")
  );
}

/** @param {string} dir */
export function readAssertions(dir) {
  const record = readObject(resolve(dir, "assertions.json"));
  const checks = record["checks"] ?? [];
  assert(Array.isArray(checks) && checks.every(isCheckResult));
  assert(typeof record["ok"] === "boolean" && typeof record["writtenAt"] === "string");
  return { ...record, checks, ok: record["ok"], writtenAt: record["writtenAt"] };
}

/**
 * @param {string} dir
 * @param {Check[]} checks
 */
export function runAssertions(dir, checks) {
  let ok = true;
  /** @type {CheckResult[]} */
  const results = [];
  for (const check of checks) {
    try {
      const passed = Boolean(check.fn());
      if (!passed) {
        ok = false;
      }
      results.push({
        id: check.id,
        ok: passed,
        ...(passed ? {} : { error: check.error ?? "failed" }),
      });
    } catch (error) {
      ok = false;
      results.push({
        id: check.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const assertions = { ok, checks: results, writtenAt: new Date().toISOString() };
  writeFileSync(resolve(dir, "assertions.json"), JSON.stringify(assertions, null, 2));
  if (!ok) {
    const lines = [
      "# Assertion Failures",
      "",
      ...results
        .filter((result) => !result.ok)
        .map((result) => `- **${result.id}**: ${result.error ?? "failed"}`),
      "",
      `Total: ${results.filter((result) => !result.ok).length} failure(s)`,
    ];
    writeFileSync(resolve(dir, "failures.md"), `${lines.join("\n")}\n`);
  }
  return assertions;
}

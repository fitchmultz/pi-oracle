/**
 * Artifact helpers for the pi-oracle Crabbox platform smoke gate.
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** @param {string} path */
export function readObject(path) {
  /** @type {unknown} */
  const value = JSON.parse(readFileSync(path, "utf8"));
  assert(isRecord(value));
  return value;
}

/** @param {unknown} value */
export function stringList(value) {
  assert(Array.isArray(value) && value.every((item) => typeof item === "string"));
  return value;
}

/**
 * @param {string} artifactRoot
 * @param {string} runId
 * @param {string} targetName
 * @param {string} suiteName
 */
export function createSuiteDir(artifactRoot, runId, targetName, suiteName) {
  const dir = resolve(process.cwd(), artifactRoot, runId, targetName, suiteName);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * @param {string} dir
 * @param {string} command
 */
export function writeCommand(dir, command) {
  writeFileSync(resolve(dir, "command.txt"), `${command}\n`);
}

/**
 * @param {string} dir
 * @param {number} code
 * @param {NodeJS.Signals | null} signal
 */
export function writeExitCode(dir, code, signal) {
  writeFileSync(resolve(dir, "exit-code.txt"), `code=${code}\nsignal=${signal ?? "none"}\n`);
}

/**
 * @param {string} dir
 * @param {object} data
 */
export function writeSummary(dir, data) {
  writeFileSync(
    resolve(dir, "summary.json"),
    JSON.stringify({ ...data, writtenAt: new Date().toISOString() }, null, 2),
  );
}

/**
 * @param {string} dir
 * @param {string[]} [expectedFiles]
 */
export function writeManifest(dir, expectedFiles) {
  /** @type {string[]} */
  const present = [];
  /** @param {string} current */
  function walk(current) {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const fullPath = resolve(current, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        present.push(relative(dir, fullPath));
      }
    }
  }
  if (existsSync(dir)) {
    walk(dir);
  }
  if (!present.includes("artifact-manifest.json")) {
    present.push("artifact-manifest.json");
  }
  const expected = [...new Set([...(expectedFiles ?? []), "artifact-manifest.json"])];
  const manifest = {
    expected,
    present,
    missing: expected.filter((file) => !present.includes(file)),
    writtenAt: new Date().toISOString(),
  };
  writeFileSync(resolve(dir, "artifact-manifest.json"), JSON.stringify(manifest, null, 2));
  return manifest;
}

/** @param {string} text */
export function scanForSecrets(text) {
  const violations = [];
  /** @type {[RegExp, string][]} */
  const patterns = [
    [/bearer\s+[A-Za-z0-9\-._~+/]{20,}=*/gi, "bearer token"],
    [/Authorization:\s*Bearer\s+[A-Za-z0-9\-._~+/]{20,}=*/gi, "authorization header"],
    [/connect\.sid=[A-Za-z0-9%]+/gi, "session cookie"],
    [
      /"(?:apiKey|accessToken|refreshToken|session|cookie|password)"\s*:\s*"[^"\s]{12,}"/gi,
      "auth/token JSON field",
    ],
    [
      /SWEET_COOKIE_(?:CHROME|BRAVE|EDGE)_SAFE_STORAGE_PASSWORD=[^\s]+/gi,
      "Sweet Cookie safe-storage password",
    ],
    [
      /[A-Z0-9_]*(?:API_KEY|TOKEN|SECRET|PASSWORD)=[A-Za-z0-9_./+~=-]{16,}/g,
      "secret environment assignment",
    ],
    [/\bsk-[A-Za-z0-9_-]{20,}\b/g, "OpenAI-style API key"],
    [/\bAIza[0-9A-Za-z_-]{20,}\b/g, "Google-style API key"],
  ];
  for (const [pattern, label] of patterns) {
    if (pattern.test(text)) {
      violations.push(`potential ${label}`);
    }
  }
  return violations;
}

/** @param {string} dir */
export function scanArtifacts(dir) {
  /** @type {{ file: string, violation: string }[]} */
  const findings = [];
  /** @param {string} current */
  function walk(current) {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const fullPath = resolve(current, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      const ext = entry.name.split(".").pop()?.toLowerCase() ?? "";
      if (
        ![
          "txt",
          "json",
          "jsonl",
          "md",
          "log",
          "ansi",
          "html",
          "yml",
          "yaml",
          "js",
          "mjs",
          "ts",
        ].includes(ext)
      ) {
        continue;
      }
      try {
        const content = readFileSync(fullPath, "utf8");
        for (const violation of scanForSecrets(content)) {
          findings.push({ file: relative(dir, fullPath), violation });
        }
      } catch {
        // Ignore unreadable/binary artifacts.
      }
    }
  }
  if (existsSync(dir)) {
    walk(dir);
  }
  return findings;
}

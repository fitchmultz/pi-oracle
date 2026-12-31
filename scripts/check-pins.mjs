#!/usr/bin/env node
// Verifies GitHub Actions SHA pins and release automation alignment,
// container image SHA-256 digests, and Dockerfile npm pinning.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs as parseNodeArgs } from "node:util";
import { forEachChild, parse as parseShell } from "unbash";
import { LineCounter, isMap, isScalar, isSeq, parseDocument, visit } from "yaml";

/** @import { SyntaxNode } from "unbash" */
/** @import { Pair, YAMLMap } from "yaml" */

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOCAL_USES_RE = /^\.\/[^\s@]+$/;
const SHA_USES_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[^\s@]+)?@[0-9a-f]{40}$/;
const RELEASE_AUTOMATION_USES_RE =
  /^fitchmultz\/\.github\/\.github\/(?:workflows\/(?:npm-release(?:-[\w-]+)?|pi-compatibility|resolve-hosts)\.ya?ml|actions\/[^\s@]+)@/i;
const RELEASE_PLAN_REF_RE = /^\$\{\{\s*needs\.plan\.outputs\.automation-ref\s*\}\}$/;
const COMPATIBILITY_REF_RE = /^\$\{\{\s*inputs\.automation-ref\s*\}\}$/;
const DOCKER_USES_RE = /^docker:\/\/[^\s@]+@sha256:[0-9a-f]{64}$/;
const IMAGE_DIGEST_RE = /^(?:docker:\/\/)?[^\s@]+@sha256:[0-9a-f]{64}$/;
const PACKAGE_MANAGER_NPM_RE = /^npm@(\d+\.\d+\.\d+)$/;
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SHA256_MSG = "must be pinned with @sha256:<64 lowercase hex chars>";
const SHELL_BINS = new Set(["sh", "bash", "/bin/sh", "/bin/bash"]);
const NPM_VALUE_FLAGS = new Set(
  "--prefix -C --cache --registry --userconfig --globalconfig --location --loglevel --tag --workspace -w".split(
    " ",
  ),
);

/**
 * @typedef {{ file: string, line: number, message: string }} Violation
 * @typedef {{ line: number, text: string }} DockerfileInstruction
 * @typedef {(file: string, lc: LineCounter, pair: Pair, owner: unknown) => void} UsesChecker
 */

/** @param {string[]} argv @returns {{ help: true } | { help: false, root: string }} */
function parseCliArgs(argv) {
  const { values } = parseNodeArgs({
    args: argv.slice(2),
    options: {
      help: { type: "boolean", short: "h", default: false },
      root: { type: "string" },
    },
    allowPositionals: false,
    strict: true,
  });
  if (values.help) {
    return { help: true };
  }
  if (values.root !== undefined && values.root.trim() === "") {
    throw new Error("Option --root requires a non-empty directory path");
  }
  return { help: false, root: values.root === undefined ? DEFAULT_ROOT : resolve(values.root) };
}

/** @param {Violation[]} out @param {string} file @param {number} line @param {string} message */
const fail = (out, file, line, message) => out.push({ file, line, message });

/** @param {LineCounter} lineCounter @param {unknown} node @param {number} fallback */
function nodeLine(lineCounter, node, fallback) {
  if (
    node !== null &&
    typeof node === "object" &&
    "range" in node &&
    Array.isArray(node.range) &&
    typeof node.range[0] === "number"
  ) {
    const line = lineCounter.linePos(node.range[0]).line;
    if (line > 0) {
      return line;
    }
  }
  return fallback;
}

/** @param {unknown} key @returns {string | undefined} */
function scalarString(key) {
  return isScalar(key) && typeof key.value === "string" ? key.value : undefined;
}

/** @param {YAMLMap} map @param {string} key @returns {Pair[]} */
function mapPairsByKey(map, key) {
  return map.items.filter((pair) => scalarString(pair.key) === key);
}

/** @param {string} uses @returns {string | null} */
function validateUsesValue(uses) {
  if (uses === "") {
    return "empty uses reference";
  }
  if (uses.startsWith("./")) {
    return LOCAL_USES_RE.test(uses) ? null : `invalid local workflow/action path "${uses}"`;
  }
  if (uses.startsWith("docker://")) {
    return DOCKER_USES_RE.test(uses) ? null : `docker:// action "${uses}" ${SHA256_MSG}`;
  }
  if (SHA_USES_RE.test(uses)) {
    return null;
  }
  return `action/workflow "${uses}" must be pinned to a full 40-character lowercase hex commit SHA`;
}

/** @param {YAMLMap} inputs @param {string} key @returns {unknown} */
function actionInput(inputs, key) {
  return inputs.items.findLast((entry) => scalarString(entry.key)?.toLowerCase() === key)?.value;
}

/** @param {string} file @param {YAMLMap} inputs */
function suppliesAutomation(file, inputs) {
  const repository = scalarString(actionInput(inputs, "repository"))?.trim() ?? "";
  if (repository.toLowerCase() === "fitchmultz/.github") {
    return true;
  }
  if (file !== ".github/workflows/npm-release.yml") {
    return false;
  }
  // Checkout resolves the destination against the workspace. The release runs
  // automation/scripts there, and an expression cannot establish a different repo.
  const path = scalarString(actionInput(inputs, "path"))?.trim() ?? "";
  return repository.includes("${{") || resolve(path) === resolve("automation");
}

/** @param {Violation[]} out @returns {UsesChecker} */
function createUsesChecker(out) {
  /** @type {{ sha: string, file: string, line: number } | undefined} */
  let automationPin;
  /** @param {string} file @param {number} line @param {string} sha */
  const checkAutomationPin = (file, line, sha) => {
    automationPin ??= { sha, file, line };
    if (sha !== automationPin.sha) {
      fail(
        out,
        file,
        line,
        `release automation pin "${sha}" does not match "${automationPin.sha}" at ${automationPin.file}:${automationPin.line}; update together`,
      );
    }
  };
  /** @param {string} file @param {LineCounter} lc @param {YAMLMap} inputs @param {boolean} checkout */
  const checkRef = (file, lc, inputs, checkout) => {
    if (checkout && !suppliesAutomation(file, inputs)) {
      return;
    }
    const ref = actionInput(inputs, checkout ? "ref" : "automation-ref");
    if (!checkout && ref === undefined) {
      return;
    }
    const refLine = nodeLine(lc, ref, nodeLine(lc, inputs, 1));
    // Checkout recognizes a commit SHA after trimming ASCII whitespace only.
    const raw = scalarString(ref) ?? "";
    const value = checkout ? raw.replace(/^[\t\n\v\f\r ]+|[\t\n\v\f\r ]+$/g, "") : raw;
    const source =
      !checkout && file === ".github/workflows/pi-compatibility.yml"
        ? COMPATIBILITY_REF_RE
        : RELEASE_PLAN_REF_RE;
    if (/^[0-9a-f]{40}$/.test(value)) {
      checkAutomationPin(file, refLine, value);
    } else if (!source.test(value)) {
      fail(
        out,
        file,
        refLine,
        `release automation ${checkout ? "checkout ref" : "input"} must use the shared commit SHA or the resolved automation-ref`,
      );
    }
  };
  return (file, lc, pair, owner) => {
    const line = nodeLine(lc, pair.value, nodeLine(lc, pair.key, 1));
    const uses = scalarString(pair.value)?.trim();
    if (uses === undefined) {
      fail(out, file, line, "uses value must be a string scalar");
      return;
    }
    const error = validateUsesValue(uses);
    if (error !== null) {
      fail(out, file, line, error);
      return;
    }
    const checkout = /^actions\/checkout@/i.test(uses);
    if (RELEASE_AUTOMATION_USES_RE.test(uses)) {
      checkAutomationPin(file, line, uses.slice(uses.lastIndexOf("@") + 1));
    } else if (!checkout && uses !== "./.github/workflows/pi-compatibility.yml") {
      return;
    }
    const inputs = isMap(owner) ? owner.get("with", true) : undefined;
    if (isMap(inputs)) {
      checkRef(file, lc, inputs, checkout);
    }
  };
}

/** @param {string} file @param {LineCounter} lc @param {string} label @param {unknown} node @param {number} fallbackLine @param {Violation[]} out */
function checkContainerNode(file, lc, label, node, fallbackLine, out) {
  const line = nodeLine(lc, node, fallbackLine);
  const scalar = scalarString(node);
  if (scalar !== undefined) {
    const trimmed = scalar.trim();
    if (!IMAGE_DIGEST_RE.test(trimmed)) {
      fail(out, file, line, `${label} "${trimmed}" ${SHA256_MSG}`);
    }
    return;
  }
  if (!isMap(node)) {
    fail(out, file, line, `${label} must be a pinned image string or mapping`);
    return;
  }
  const images = mapPairsByKey(node, "image");
  if (images.length === 0) {
    fail(out, file, line, `${label} mapping must declare a pinned image`);
    return;
  }
  for (const pair of images) {
    const imageLine = nodeLine(lc, pair.value, nodeLine(lc, pair.key, line));
    const image = scalarString(pair.value);
    if (image === undefined) {
      fail(out, file, imageLine, `${label}.image must be a string scalar`);
    } else if (!IMAGE_DIGEST_RE.test(image.trim())) {
      fail(out, file, imageLine, `container image "${image.trim()}" ${SHA256_MSG}`);
    }
  }
}

/** @param {string} file @param {LineCounter} lc @param {unknown} node @param {number} fallbackLine @param {string} label @param {Violation[]} out @returns {Pair[]} */
function mappingPairs(file, lc, node, fallbackLine, label, out) {
  if (isMap(node)) {
    return node.items;
  }
  fail(out, file, nodeLine(lc, node, fallbackLine), `${label} must be a YAML mapping`);
  return [];
}

/** @param {string} file @param {LineCounter} lc @param {unknown} stepsNode @param {number} fallbackLine @param {UsesChecker} checkUses @param {Violation[]} out */
function checkJobSteps(file, lc, stepsNode, fallbackLine, checkUses, out) {
  const line = nodeLine(lc, stepsNode, fallbackLine);
  if (!isSeq(stepsNode)) {
    fail(out, file, line, "steps must be a YAML sequence");
    return;
  }
  for (const step of stepsNode.items) {
    for (const pair of mappingPairs(file, lc, step, line, "step", out)) {
      if (scalarString(pair.key) === "uses") {
        checkUses(file, lc, pair, step);
      }
    }
  }
}

/** @param {string} file @param {LineCounter} lc @param {Pair} job @param {UsesChecker} checkUses @param {Violation[]} out */
function checkWorkflowJob(file, lc, job, checkUses, out) {
  const keyLine = nodeLine(lc, job.key, 1);
  const jobName = scalarString(job.key);
  if (jobName === undefined) {
    fail(out, file, keyLine, "job key must be a string scalar");
    return;
  }
  for (const entry of mappingPairs(file, lc, job.value, keyLine, `job "${jobName}"`, out)) {
    const entryLine = nodeLine(lc, entry.key, keyLine);
    const key = scalarString(entry.key);
    if (key === "uses") {
      checkUses(file, lc, entry, job.value);
    } else if (key === "steps") {
      checkJobSteps(file, lc, entry.value, entryLine, checkUses, out);
    } else if (key === "container") {
      checkContainerNode(file, lc, "container", entry.value, entryLine, out);
    } else if (key === "services") {
      for (const svc of mappingPairs(file, lc, entry.value, entryLine, "services", out)) {
        const svcLine = nodeLine(lc, svc.key, entryLine);
        const svcName = scalarString(svc.key);
        if (svcName === undefined) {
          fail(out, file, svcLine, "service key must be a string scalar");
        } else {
          checkContainerNode(file, lc, `service "${svcName}"`, svc.value, svcLine, out);
        }
      }
    }
  }
}

/** @param {string} root @param {string} filePath @param {UsesChecker} checkUses @param {Violation[]} out */
function checkWorkflowFile(root, filePath, checkUses, out) {
  const file = relative(root, filePath).split(sep).join("/");
  const lineCounter = new LineCounter();
  const doc = parseDocument(readFileSync(filePath, "utf8"), {
    lineCounter,
    merge: false,
    prettyErrors: false,
  });
  if (doc.errors.length > 0) {
    for (const error of doc.errors) {
      fail(out, file, error.linePos?.[0]?.line ?? 1, `YAML parse error: ${error.message}`);
    }
    return;
  }
  const violationsBefore = out.length;
  visit(doc, {
    Alias(_key, node) {
      fail(
        out,
        file,
        nodeLine(lineCounter, node, 1),
        "YAML aliases are not allowed in workflows because they cannot bypass pin verification",
      );
    },
    Pair(_key, pair) {
      if (scalarString(pair.key) === "<<") {
        fail(
          out,
          file,
          nodeLine(lineCounter, pair.key, 1),
          'YAML merge keys ("<<") are not allowed in workflows because they cannot bypass pin verification',
        );
      }
    },
  });
  if (out.length > violationsBefore) {
    return;
  }
  if (!isMap(doc.contents)) {
    fail(out, file, nodeLine(lineCounter, doc.contents, 1), "workflow root must be a YAML mapping");
    return;
  }
  const jobs = mapPairsByKey(doc.contents, "jobs");
  if (jobs.length === 0) {
    fail(out, file, nodeLine(lineCounter, doc.contents, 1), "workflow must declare jobs");
    return;
  }
  for (const entry of jobs) {
    const entryLine = nodeLine(lineCounter, entry.key, 1);
    for (const job of mappingPairs(file, lineCounter, entry.value, entryLine, "jobs", out)) {
      checkWorkflowJob(file, lineCounter, job, checkUses, out);
    }
  }
}

/** @param {string} root @param {Violation[]} out */
function checkWorkflows(root, out) {
  const dir = join(root, ".github", "workflows");
  if (!existsSync(dir)) {
    fail(out, ".github/workflows", 1, "workflows directory not found");
    return;
  }
  const files = readdirSync(dir)
    .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
    .sort((a, b) => a.localeCompare(b));
  if (files.length === 0) {
    fail(out, ".github/workflows", 1, "no workflow files found");
    return;
  }
  const checkUses = createUsesChecker(out);
  for (const name of files) {
    checkWorkflowFile(root, join(dir, name), checkUses, out);
  }
}

/** @param {string} root @param {Violation[]} out @returns {string | null} */
function readExpectedPackageManager(root, out) {
  const pkgPath = join(root, "package.json");
  if (!existsSync(pkgPath)) {
    fail(out, "package.json", 1, "package.json not found");
    return null;
  }
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(pkgPath, "utf8"));
  } catch (error) {
    fail(
      out,
      "package.json",
      1,
      `invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
  if (
    parsed === null ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    !("packageManager" in parsed) ||
    typeof parsed.packageManager !== "string"
  ) {
    fail(out, "package.json", 1, "package.json must declare a string packageManager");
    return null;
  }
  if (!PACKAGE_MANAGER_NPM_RE.test(parsed.packageManager)) {
    fail(
      out,
      "package.json",
      1,
      `expected packageManager npm@<x>.<y>.<z>, got "${parsed.packageManager}"`,
    );
    return null;
  }
  return parsed.packageManager;
}

/** @param {string} content @returns {DockerfileInstruction[]} */
function parseDockerfileInstructions(content) {
  /** @type {DockerfileInstruction[]} */
  const instructions = [];
  let text = "";
  let start = 0;
  for (const [idx, raw] of content.split(/\r?\n/).entries()) {
    const trimmed = raw.trim();
    if (trimmed.startsWith("#") || (start === 0 && trimmed === "")) {
      continue;
    }
    if (start === 0) {
      start = idx + 1;
    }
    if (trimmed.endsWith("\\")) {
      text += `${trimmed.slice(0, -1)} `;
    } else {
      instructions.push({ line: start, text: `${text}${trimmed}`.trim() });
      text = "";
      start = 0;
    }
  }
  if (start !== 0 && text.trim() !== "") {
    instructions.push({ line: start, text: text.trim() });
  }
  return instructions;
}

/** @param {string} source @returns {{ ok: true, commands: string[][] } | { ok: false, error: string }} */
function parseShellCommands(source) {
  let parsed;
  try {
    parsed = parseShell(source);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  if (parsed.errors !== undefined && parsed.errors.length > 0) {
    return { ok: false, error: parsed.errors[0]?.message ?? "invalid shell syntax" };
  }
  /** @type {string[][]} */
  const commands = [];
  /** @param {SyntaxNode} node */
  const collect = (node) => {
    if (node.type === "Command" && node.name !== undefined) {
      commands.push([
        node.name.value,
        ...node.args.map((arg) => (arg.type === "Word" ? arg.value : arg.text)),
      ]);
    }
    forEachChild(node, collect);
  };
  collect(parsed);
  return { ok: true, commands };
}

/** @param {string} file @param {DockerfileInstruction} inst @param {Set<string>} aliases @param {Violation[]} out */
function checkDockerfileFrom(file, inst, aliases, out) {
  const match = inst.text.match(/^FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+([A-Za-z0-9._-]+))?$/i);
  if (match === null) {
    return { matched: false, external: null };
  }
  const image = match[1] ?? "";
  const alias = match[2];
  /** @type {{ image: string, line: number } | null} */
  let external = null;
  if (!aliases.has(image.toLowerCase())) {
    if (!IMAGE_DIGEST_RE.test(image)) {
      fail(out, file, inst.line, `external FROM image "${image}" ${SHA256_MSG}`);
    }
    external = { image, line: inst.line };
  }
  if (alias !== undefined && alias !== "") {
    aliases.add(alias.toLowerCase());
  }
  return { matched: true, external };
}

/** @param {string} file @param {DockerfileInstruction} inst @param {Set<string>} aliases @param {Violation[]} out */
function checkDockerfileCopyFrom(file, inst, aliases, out) {
  const copyMatch = /^COPY\s+(.+)$/i.exec(inst.text);
  if (copyMatch === null) {
    return false;
  }
  const parsed = parseShellCommands(copyMatch[1] ?? "");
  if (!parsed.ok) {
    fail(out, file, inst.line, `Dockerfile COPY parse error: ${parsed.error}`);
    return true;
  }
  for (const token of parsed.commands[0] ?? []) {
    if (token === "--" || !token.startsWith("--")) {
      break;
    }
    const ref = /^--from=(.+)$/i.exec(token)?.[1];
    if (
      ref !== undefined &&
      !/^[0-9]+$/.test(ref) &&
      !aliases.has(ref.toLowerCase()) &&
      !IMAGE_DIGEST_RE.test(ref)
    ) {
      fail(out, file, inst.line, `external COPY --from image "${ref}" ${SHA256_MSG}`);
    }
  }
  return true;
}

/** @param {string[]} args @param {number} start */
function skipEnvArgs(args, start) {
  let idx = start;
  while (idx < args.length) {
    const tok = args[idx] ?? "";
    if (tok === "-u" || tok === "--unset") {
      idx += 2;
    } else if (tok.startsWith("-") || ENV_ASSIGN_RE.test(tok)) {
      idx += 1;
    } else {
      break;
    }
  }
  return idx;
}

/** @param {string[]} args @param {number} start @returns {string | null} */
function findShellCommandScript(args, start) {
  for (let i = start; i < args.length; i += 1) {
    const tok = args[i] ?? "";
    if (tok === "--") {
      return null;
    }
    if (tok === "-c" || /^-[A-Za-z]*c[A-Za-z]*$/.test(tok)) {
      return args[i + 1] ?? null;
    }
    if (!tok.startsWith("-")) {
      return null;
    }
    if (tok === "-o" || tok === "+o" || /^[-+][A-Za-z]*o$/.test(tok)) {
      i += 1;
    }
  }
  return null;
}

/** @param {string} file @param {number} line @param {string[]} args @param {Violation[]} out @param {number} [depth] @returns {string[][]} */
function unwrapCommandArgs(file, line, args, out, depth = 0) {
  if (depth > 3 || args.length === 0) {
    return [];
  }
  let idx = 0;
  while (idx < args.length && ENV_ASSIGN_RE.test(args[idx] ?? "")) {
    idx += 1;
  }
  const cmd = args[idx] ?? "";
  if (cmd === "env") {
    return unwrapCommandArgs(file, line, args.slice(skipEnvArgs(args, idx + 1)), out, depth + 1);
  }
  if (SHELL_BINS.has(cmd)) {
    const script = findShellCommandScript(args, idx + 1);
    if (script !== null) {
      const nested = parseShellCommands(script);
      if (!nested.ok) {
        fail(out, file, line, `Dockerfile RUN shell parse error: ${nested.error}`);
        return [];
      }
      return nested.commands.flatMap((seg) => unwrapCommandArgs(file, line, seg, out, depth + 1));
    }
  }
  return idx < args.length ? [args.slice(idx)] : [];
}

/** @param {string} file @param {DockerfileInstruction} inst @param {Violation[]} out @returns {string[][]} */
function extractRunSegments(file, inst, out) {
  const body = inst.text
    .replace(/^RUN\s+/i, "")
    .trim()
    .replace(/^(?:--\S+\s+)+/, "");
  if (body === "" || body.startsWith("--")) {
    return [];
  }
  if (body.startsWith("[")) {
    try {
      /** @type {unknown} */
      const parsed = JSON.parse(body);
      if (Array.isArray(parsed) && parsed.every((entry) => typeof entry === "string")) {
        return unwrapCommandArgs(file, inst.line, parsed, out);
      }
    } catch {
      // Fall through to shell-form parsing.
    }
  }
  const parsed = parseShellCommands(body);
  if (!parsed.ok) {
    fail(out, file, inst.line, `Dockerfile RUN shell parse error: ${parsed.error}`);
    return [];
  }
  return parsed.commands.flatMap((seg) => unwrapCommandArgs(file, inst.line, seg, out));
}

/** @param {string[]} args */
function findNpmSubcommandIndex(args) {
  for (let i = 1; i < args.length; i += 1) {
    const tok = args[i] ?? "";
    if (NPM_VALUE_FLAGS.has(tok)) {
      i += 1;
    } else if (!tok.startsWith("-")) {
      return i;
    }
  }
  return -1;
}

/** @param {string[]} args @param {number} subcmdIdx */
function parseNpmInstallOptions(args, subcmdIdx) {
  let hasIgnoreScripts = false;
  let isGlobal = false;
  /** @type {string[]} */
  const specs = [];
  for (let i = 1; i < args.length; i += 1) {
    const tok = args[i] ?? "";
    if (i === subcmdIdx) {
      continue;
    }
    if (tok === "--ignore-scripts" || tok === "--ignore-scripts=true") {
      hasIgnoreScripts = true;
    } else if (tok === "--no-ignore-scripts" || tok === "--ignore-scripts=false") {
      hasIgnoreScripts = false;
    } else if (tok === "-g" || tok === "--global" || tok === "--location=global") {
      isGlobal = true;
    } else if (tok === "--location" && args[i + 1] === "global") {
      isGlobal = true;
      i += 1;
    } else if (NPM_VALUE_FLAGS.has(tok)) {
      i += 1;
    } else if (!tok.startsWith("-")) {
      specs.push(tok);
    }
  }
  return { hasIgnoreScripts, isGlobal, specs };
}

/** @param {string[]} seg */
function analyzeNpmInstall(seg) {
  const bin = seg[0] ?? "";
  if (bin !== "npm" && !bin.endsWith("/npm")) {
    return null;
  }
  const subIdx = findNpmSubcommandIndex(seg);
  const sub = subIdx === -1 ? "" : (seg[subIdx] ?? "");
  return sub === "install" || sub === "i" ? parseNpmInstallOptions(seg, subIdx) : null;
}

/** @param {string} file @param {DockerfileInstruction} inst @param {string | null} pm @param {Violation[]} out */
function checkDockerfileRun(file, inst, pm, out) {
  if (!/^RUN\b/i.test(inst.text)) {
    return false;
  }
  let foundExact = false;
  for (const seg of extractRunSegments(file, inst, out)) {
    const info = analyzeNpmInstall(seg);
    if (info === null) {
      continue;
    }
    if (!info.hasIgnoreScripts) {
      fail(out, file, inst.line, "Dockerfile npm install must pass --ignore-scripts");
    }
    const npmSpecs = info.specs.filter((s) => s === "npm" || s.startsWith("npm@"));
    const invalid = pm === null ? [] : npmSpecs.filter((s) => s !== pm);
    if (invalid.length > 0 && pm !== null) {
      const bad = invalid.join(", ");
      fail(out, file, inst.line, `Dockerfile npm install has invalid "${bad}"; expected "${pm}"`);
    }
    if (info.isGlobal && pm !== null) {
      if (info.hasIgnoreScripts && npmSpecs.includes(pm) && invalid.length === 0) {
        foundExact = true;
      } else if (invalid.length === 0) {
        const msg = `Dockerfile global npm install must install "${pm}" with --ignore-scripts`;
        fail(out, file, inst.line, msg);
      }
    }
  }
  return foundExact;
}

/** @param {string} root @param {string | null} pm @param {Violation[]} out @returns {{ image: string, line: number } | null} */
function checkDockerfile(root, pm, out) {
  const dockerfilePath = join(root, "scripts", "platform-smoke", "Dockerfile.ubuntu");
  const file = relative(root, dockerfilePath).split(sep).join("/");
  if (!existsSync(dockerfilePath)) {
    fail(out, file, 1, "Dockerfile.ubuntu not found");
    return null;
  }
  /** @type {Set<string>} */
  const aliases = new Set();
  /** @type {{ image: string, line: number } | null} */
  let lastFrom = null;
  let foundExact = false;
  for (const inst of parseDockerfileInstructions(readFileSync(dockerfilePath, "utf8"))) {
    const fromResult = checkDockerfileFrom(file, inst, aliases, out);
    if (fromResult.matched) {
      lastFrom = fromResult.external ?? lastFrom;
    } else if (!checkDockerfileCopyFrom(file, inst, aliases, out)) {
      foundExact = checkDockerfileRun(file, inst, pm, out) || foundExact;
    }
  }
  if (lastFrom === null) {
    fail(out, file, 1, "no external FROM instruction found");
  }
  if (pm !== null && !foundExact) {
    const msg = `Dockerfile must install exact packageManager "${pm}" globally with --ignore-scripts`;
    fail(out, file, 1, msg);
  }
  return lastFrom;
}

/** @param {string} root @param {{ image: string, line: number } | null} finalFrom @param {Violation[]} out */
function checkPlatformSmokeConfig(root, finalFrom, out) {
  const configPath = join(root, "platform-smoke.config.mjs");
  const file = relative(root, configPath).split(sep).join("/");
  if (!existsSync(configPath)) {
    fail(out, file, 1, "platform-smoke.config.mjs not found");
    return;
  }
  const content = readFileSync(configPath, "utf8");
  const match = /\bubuntuContainerBaseImage\s*:\s*["']([^"']+)["']/.exec(content);
  if (match === null) {
    fail(out, file, 1, "platform-smoke.config.mjs must define string ubuntuContainerBaseImage");
    return;
  }
  const baseImage = match[1] ?? "";
  const line = content.slice(0, match.index).split(/\r?\n/).length;
  if (!IMAGE_DIGEST_RE.test(baseImage)) {
    fail(out, file, line, `ubuntuContainerBaseImage "${baseImage}" ${SHA256_MSG}`);
  }
  if (finalFrom !== null && baseImage !== finalFrom.image) {
    const msg = `ubuntuContainerBaseImage "${baseImage}" does not match final external FROM "${finalFrom.image}" in scripts/platform-smoke/Dockerfile.ubuntu:${finalFrom.line}`;
    fail(out, file, line, msg);
  }
}

try {
  const parsed = parseCliArgs(process.argv);
  if (parsed.help) {
    console.log(
      "Usage: node scripts/check-pins.mjs [--root <dir>]\n\n" +
        "Options:\n  --root <dir>   Repository root to verify (default: repo root)\n  --help, -h     Show this help",
    );
  } else {
    /** @type {Violation[]} */
    const out = [];
    checkWorkflows(parsed.root, out);
    const pm = readExpectedPackageManager(parsed.root, out);
    checkPlatformSmokeConfig(parsed.root, checkDockerfile(parsed.root, pm, out), out);
    for (const v of out) {
      console.error(`${v.file}:${v.line}: ${v.message}`);
    }
    if (out.length > 0) {
      process.exitCode = 1;
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}

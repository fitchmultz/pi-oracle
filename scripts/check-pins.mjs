#!/usr/bin/env node
// Verifies GitHub Actions SHA pins, container image SHA-256 digests,
// first-party reusable workflow waiver boundaries, and Dockerfile npm pinning.
// Zero npm dependencies: runs in CI before `npm ci`.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOCAL_USES_RE = /^\.\/[^\s@]+$/;
const FIRST_PARTY_WORKFLOW_RE =
  /^fitchmultz\/\.github\/\.github\/workflows\/[A-Za-z0-9._-]+\.yml@main$/;
const THIRD_PARTY_SHA_USES_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[^\s@]+)?@[0-9a-f]{40}$/;
const DOCKER_USES_RE = /^docker:\/\/[^\s@]+@sha256:[0-9a-f]{64}$/;
const IMAGE_DIGEST_RE = /^(?:docker:\/\/)?[^\s@]+@sha256:[0-9a-f]{64}$/;
const PACKAGE_MANAGER_NPM_RE = /^npm@(\d+\.\d+\.\d+)$/;
const BLOCK_SCALAR_HEADER_RE = /^([|>])([+-]?)([1-9]?)([+-]?)(?:\s+#.*)?$/;
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SHELL_TOKEN_RE =
  /'([^']*)'|"((?:\\.|[^"\\])*)"|(&&|\|\||[|;()\n])|([ \t]+)|((?:\\.|[^\s"'&|;()])+)/g;
const SHA256_MSG = "must be pinned with @sha256:<64 lowercase hex chars>";
const SHELL_BINS = new Set(["sh", "bash", "/bin/sh", "/bin/bash"]);
/** @type {Record<string, string>} */
const DOUBLE_ESCAPES = { n: "\n", r: "\r", t: "\t", "\\": "\\", '"': '"', "/": "/" };
const NPM_VALUE_FLAGS = new Set(
  "--prefix -C --cache --registry --userconfig --globalconfig --location --loglevel --tag --workspace -w".split(
    " ",
  ),
);

/**
 * @typedef {{ file: string, line: number, message: string }} Violation
 * @typedef {{ kind: "scalar", value: string, line: number }} YamlScalar
 * @typedef {{ key: string, keyLine: number, value: YamlNode }} YamlMapEntry
 * @typedef {{ kind: "map", entries: YamlMapEntry[], line: number }} YamlMap
 * @typedef {{ kind: "seq", items: YamlNode[], line: number }} YamlSeq
 * @typedef {YamlScalar | YamlMap | YamlSeq} YamlNode
 * @typedef {{ lines: string[], line: number }} BlockState
 * @typedef {{ lines: string[], line: number, col: number }} FlowCursor
 */

class YamlParseError extends Error {
  /** @param {string} message @param {number} line */
  constructor(message, line) {
    super(message);
    this.line = line;
  }
}

/** @param {string[]} argv @returns {{ help: true } | { help: false, root: string }} */
function parseArgs(argv) {
  let root = DEFAULT_ROOT;
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      return { help: true };
    }
    if (arg === "--root") {
      const next = argv[i + 1];
      if (next === undefined || next.trim() === "") {
        throw new Error("Option --root requires a non-empty directory path");
      }
      root = resolve(next);
      i += 1;
      continue;
    }
    throw new Error(`Unknown argument: ${String(arg)}`);
  }
  return { help: false, root };
}

/** @param {Violation[]} out @param {string} file @param {number} line @param {string} message */
const fail = (out, file, line, message) => out.push({ file, line, message });
/** @param {string | undefined} ch */
const isWs = (ch) => ch === " " || ch === "\t";
/** @param {string} line */
const leadingSpaces = (line) => /^ */.exec(line)?.[0].length ?? 0;
/** @param {string} line @param {number} start */
const skipWs = (line, start) => start + (/^[ \t]*/.exec(line.slice(start))?.[0].length ?? 0);
/** @param {string} line @param {number} col */
const isSeqLine = (line, col) =>
  line[col] === "-" && (line[col + 1] === undefined || isWs(line[col + 1]));
/** @param {string} line @param {number} idx */
const isCommentAt = (line, idx) => line[idx] === "#" && (idx === 0 || isWs(line[idx - 1]));
/** @param {string} text */
const stripComment = (text) => text.replace(/(?:^|[ \t])#.*$/, "").trim();

/** @param {string} line @param {FlowCursor} cur @param {"'" | '"'} quote */
function readQuotedChar(line, cur, quote) {
  const ch = line[cur.col] ?? "";
  if (quote === "'" && ch === "'") {
    const escaped = line[cur.col + 1] === "'";
    cur.col += escaped ? 2 : 1;
    return escaped ? { done: false, text: "'" } : { done: true, text: "" };
  }
  if (quote === '"' && ch === "\\" && cur.col + 1 < line.length) {
    const next = line[cur.col + 1] ?? "";
    cur.col += 2;
    return { done: false, text: DOUBLE_ESCAPES[next] ?? next };
  }
  cur.col += 1;
  return quote === '"' && ch === '"' ? { done: true, text: "" } : { done: false, text: ch };
}
/** @param {FlowCursor} cur @returns {YamlScalar} */
function parseQuotedScalar(cur) {
  const startLine = cur.line + 1;
  const quote = cur.lines[cur.line]?.[cur.col];
  if (quote !== "'" && quote !== '"') {
    throw new YamlParseError("Expected quoted scalar", startLine);
  }
  cur.col += 1;
  let value = "";
  while (cur.line < cur.lines.length) {
    const line = cur.lines[cur.line] ?? "";
    if (cur.col >= line.length) {
      cur.line += 1;
      cur.col = 0;
      value += " ";
      continue;
    }
    const step = readQuotedChar(line, cur, quote);
    if (step.done) {
      return { kind: "scalar", value, line: startLine };
    }
    value += step.text;
  }
  throw new YamlParseError("Unterminated quoted YAML scalar", startLine);
}
/** @param {FlowCursor} cur */
function skipFlowWs(cur) {
  while (cur.line < cur.lines.length) {
    const line = cur.lines[cur.line] ?? "";
    cur.col = skipWs(line, cur.col);
    if (cur.col < line.length && line[cur.col] !== "#") {
      return;
    }
    cur.line += 1;
    cur.col = 0;
  }
}
/** @param {string} line @param {number} idx @param {boolean} isKey */
function isFlowStop(line, idx, isKey) {
  const ch = line[idx] ?? "";
  if (ch === "," || ch === "}" || ch === "]") {
    return true;
  }
  const next = line[idx + 1];
  return isKey && ch === ":" && (next === undefined || isWs(next) || ",}]".includes(next));
}
/** @param {FlowCursor} cur @param {boolean} isKey @returns {YamlScalar} */
function parseFlowPlain(cur, isKey) {
  const startLine = cur.line + 1;
  /** @type {string[]} */
  const parts = [];
  while (cur.line < cur.lines.length) {
    const line = cur.lines[cur.line] ?? "";
    const startCol = cur.col;
    let stopped = false;
    while (cur.col < line.length && !isCommentAt(line, cur.col)) {
      if (isFlowStop(line, cur.col, isKey)) {
        stopped = true;
        break;
      }
      cur.col += 1;
    }
    const part = line.slice(startCol, cur.col).trim();
    if (part !== "") {
      parts.push(part);
    }
    if (stopped) {
      break;
    }
    cur.line += 1;
    const nextLine = cur.lines[cur.line] ?? "";
    cur.col = skipWs(nextLine, 0);
    if (isFlowStop(nextLine, cur.col, isKey)) {
      break;
    }
  }
  return { kind: "scalar", value: parts.join(" "), line: startLine };
}
/**
 * @template T
 * @param {FlowCursor} cur @param {"}" | "]"} closeCh @param {string} label @param {(ch: string) => T} readItem
 * @returns {{ items: T[], line: number }}
 */
function parseFlowList(cur, closeCh, label, readItem) {
  const line = cur.line + 1;
  cur.col += 1;
  /** @type {T[]} */
  const items = [];
  while (true) {
    skipFlowWs(cur);
    const ch = cur.lines[cur.line]?.[cur.col];
    if (ch === undefined) {
      throw new YamlParseError(`Unclosed ${label}`, line);
    }
    if (ch === closeCh) {
      cur.col += 1;
      return { items, line };
    }
    items.push(readItem(ch));
    skipFlowWs(cur);
    const sepCh = cur.lines[cur.line]?.[cur.col];
    if (sepCh === "," || sepCh === closeCh) {
      cur.col += 1;
      if (sepCh === closeCh) {
        return { items, line };
      }
      continue;
    }
    throw new YamlParseError(`Expected ',' or '${closeCh}' in ${label}`, cur.line + 1);
  }
}
/** @param {FlowCursor} cur @returns {YamlMap} */
function parseFlowMap(cur) {
  const { items: entries, line } = parseFlowList(cur, "}", "flow mapping", (ch) => {
    const keyLine = cur.line + 1;
    const keyNode = ch === '"' || ch === "'" ? parseQuotedScalar(cur) : parseFlowPlain(cur, true);
    skipFlowWs(cur);
    /** @type {YamlNode} */
    let value = { kind: "scalar", value: "", line: keyLine };
    if (cur.lines[cur.line]?.[cur.col] === ":") {
      cur.col += 1;
      skipFlowWs(cur);
      const valCh = cur.lines[cur.line]?.[cur.col];
      if (valCh !== "," && valCh !== "}") {
        value = parseFlowValue(cur);
      }
    }
    return { key: keyNode.value, keyLine, value };
  });
  return { kind: "map", entries, line };
}
/** @param {FlowCursor} cur @returns {YamlSeq} */
function parseFlowSeq(cur) {
  const { items, line } = parseFlowList(cur, "]", "flow sequence", () => parseFlowValue(cur));
  return { kind: "seq", items, line };
}
/** @param {FlowCursor} cur @returns {YamlNode} */
function parseFlowValue(cur) {
  skipFlowWs(cur);
  const ch = cur.lines[cur.line]?.[cur.col];
  if (ch === "{") {
    return parseFlowMap(cur);
  }
  if (ch === "[") {
    return parseFlowSeq(cur);
  }
  return ch === '"' || ch === "'" ? parseQuotedScalar(cur) : parseFlowPlain(cur, false);
}
/** @param {string} line @param {number} startCol @returns {{ key: string, restCol: number } | null} */
function splitBlockKeyValue(line, startCol) {
  const first = line[startCol];
  if (first === '"' || first === "'") {
    const cur = { lines: [line], line: 0, col: startCol };
    try {
      const keyScalar = parseQuotedScalar(cur);
      const colonCol = skipWs(line, cur.col);
      const after = line[colonCol + 1];
      return line[colonCol] === ":" && (after === undefined || isWs(after))
        ? { key: keyScalar.value, restCol: colonCol + 1 }
        : null;
    } catch {
      return null;
    }
  }
  for (let i = startCol; i < line.length; i += 1) {
    if (i > startCol && isCommentAt(line, i)) {
      return null;
    }
    const next = line[i + 1];
    if (line[i] === ":" && (next === undefined || isWs(next))) {
      const key = line.slice(startCol, i).trim();
      return key === "" ? null : { key, restCol: i + 1 };
    }
  }
  return null;
}
/** @param {BlockState} state */
function skipIgnorableLines(state) {
  while (state.line < state.lines.length) {
    const raw = state.lines[state.line] ?? "";
    const trimmed = raw.trim();
    if (trimmed === "" || trimmed.startsWith("#") || /^---(?:\s+#.*|\s*)?$/.test(raw)) {
      state.line += 1;
      continue;
    }
    if (/^\.\.\.(?:\s+#.*|\s*)?$/.test(raw)) {
      state.line = state.lines.length;
      return false;
    }
    return true;
  }
  return false;
}
/** @param {string[]} lines @param {"|" | ">"} style @param {string} chomp */
function joinBlockScalar(lines, style, chomp) {
  let end = lines.length;
  if (chomp !== "+") {
    while (end > 0 && lines[end - 1] === "") {
      end -= 1;
    }
  }
  const kept = lines.slice(0, end);
  let body = style === "|" ? kept.join("\n") : "";
  if (style === ">") {
    for (let i = 0; i < kept.length; i += 1) {
      const cur = kept[i] ?? "";
      body = i === 0 ? cur : `${body}${cur === "" || kept[i - 1] === "" ? "\n" : " "}${cur}`;
    }
  }
  return chomp === "-" || kept.length === 0 ? body : `${body}\n`;
}
/** @param {BlockState} state @param {number} parentIndent @param {number | null} initialIndent */
function collectBlockScalarLines(state, parentIndent, initialIndent) {
  let blockIndent = initialIndent;
  /** @type {string[]} */
  const collected = [];
  while (state.line < state.lines.length) {
    const raw = state.lines[state.line] ?? "";
    if (raw.trim() === "") {
      collected.push("");
      state.line += 1;
      continue;
    }
    const ind = leadingSpaces(raw);
    blockIndent ??= ind > parentIndent ? ind : -1;
    if (blockIndent < 0 || ind < blockIndent) {
      break;
    }
    collected.push(raw.slice(blockIndent));
    state.line += 1;
  }
  return collected;
}
/** @param {BlockState} state @param {number} lineIdx @param {number} col @param {number} parentIndent @returns {YamlScalar | null} */
function tryParseBlockScalar(state, lineIdx, col, parentIndent) {
  const match = BLOCK_SCALAR_HEADER_RE.exec((state.lines[lineIdx] ?? "").slice(col).trim());
  if (match === null) {
    return null;
  }
  const style = match[1] === ">" ? ">" : "|";
  const chomp = (match[2] ?? "") !== "" ? (match[2] ?? "") : (match[4] ?? "");
  const digit = match[3] ?? "";
  const explicitIndent = digit !== "" ? parentIndent + Number.parseInt(digit, 10) : null;
  state.line = lineIdx + 1;
  const collected = collectBlockScalarLines(state, parentIndent, explicitIndent);
  return { kind: "scalar", value: joinBlockScalar(collected, style, chomp), line: lineIdx + 1 };
}
/** @param {BlockState} state @param {number} lineIdx @param {number} parentIndent @returns {YamlNode} */
function parseNestedAfterColon(state, lineIdx, parentIndent) {
  state.line = lineIdx + 1;
  if (!skipIgnorableLines(state)) {
    return { kind: "scalar", value: "", line: lineIdx + 1 };
  }
  const nextLine = state.lines[state.line] ?? "";
  const nextIndent = leadingSpaces(nextLine);
  if (nextIndent > parentIndent) {
    return parseBlockNode(state, nextIndent);
  }
  return nextIndent === parentIndent && isSeqLine(nextLine, nextIndent)
    ? parseBlockSeq(state, nextIndent)
    : { kind: "scalar", value: "", line: lineIdx + 1 };
}
/** @param {BlockState} state @param {number} lineIdx @param {number} valCol @param {number} parentIndent @returns {YamlScalar} */
function parsePlainBlockScalar(state, lineIdx, valCol, parentIndent) {
  let value = stripComment((state.lines[lineIdx] ?? "").slice(valCol));
  state.line = lineIdx + 1;
  while (state.line < state.lines.length) {
    const next = state.lines[state.line] ?? "";
    const trimmed = next.trim();
    if (trimmed === "" || trimmed.startsWith("#") || leadingSpaces(next) <= parentIndent) {
      break;
    }
    value = `${value} ${stripComment(trimmed)}`;
    state.line += 1;
  }
  return { kind: "scalar", value, line: lineIdx + 1 };
}
/** @param {BlockState} state @param {number} lineIdx @param {number} col @param {number} parentIndent @returns {YamlNode} */
function parseInlineValue(state, lineIdx, col, parentIndent) {
  const line = state.lines[lineIdx] ?? "";
  const valCol = skipWs(line, col);
  const ch = line[valCol];
  if (ch === undefined || ch === "#") {
    return parseNestedAfterColon(state, lineIdx, parentIndent);
  }
  if (ch === "{" || ch === "[" || ch === '"' || ch === "'") {
    const cur = { lines: state.lines, line: lineIdx, col: valCol };
    const node = parseFlowValue(cur);
    state.line = cur.line + 1;
    return node;
  }
  const block =
    ch === "|" || ch === ">" ? tryParseBlockScalar(state, lineIdx, valCol, parentIndent) : null;
  return block ?? parsePlainBlockScalar(state, lineIdx, valCol, parentIndent);
}
/** @param {BlockState} state @param {number} indent @param {YamlMapEntry} [firstEntry] @returns {YamlMap} */
function parseBlockMap(state, indent, firstEntry) {
  const startLine = firstEntry !== undefined ? firstEntry.keyLine : state.line + 1;
  /** @type {YamlMapEntry[]} */
  const entries = firstEntry !== undefined ? [firstEntry] : [];
  while (skipIgnorableLines(state)) {
    const lineIdx = state.line;
    const line = state.lines[lineIdx] ?? "";
    if (leadingSpaces(line) !== indent || isSeqLine(line, indent)) {
      break;
    }
    const kv = splitBlockKeyValue(line, indent);
    if (kv === null) {
      break;
    }
    const value = parseInlineValue(state, lineIdx, kv.restCol, indent);
    entries.push({ key: kv.key, keyLine: lineIdx + 1, value });
  }
  return { kind: "map", entries, line: startLine };
}
/** @param {BlockState} state @param {number} lineIdx @param {number} dashIndent @returns {YamlNode} */
function parseSeqItem(state, lineIdx, dashIndent) {
  const line = state.lines[lineIdx] ?? "";
  const col = skipWs(line, dashIndent + 1);
  const ch = line[col];
  if (ch === undefined || ch === "#") {
    state.line = lineIdx + 1;
    const nextInd = skipIgnorableLines(state) ? leadingSpaces(state.lines[state.line] ?? "") : -1;
    return nextInd > dashIndent
      ? parseBlockNode(state, nextInd)
      : { kind: "scalar", value: "", line: lineIdx + 1 };
  }
  if (ch === "{" || ch === "[") {
    const cur = { lines: state.lines, line: lineIdx, col };
    const node = parseFlowValue(cur);
    state.line = cur.line + 1;
    return node;
  }
  if (isSeqLine(line, col)) {
    return { kind: "seq", items: [parseSeqItem(state, lineIdx, col)], line: lineIdx + 1 };
  }
  const kv = splitBlockKeyValue(line, col);
  if (kv !== null) {
    const value = parseInlineValue(state, lineIdx, kv.restCol, col);
    return parseBlockMap(state, col, { key: kv.key, keyLine: lineIdx + 1, value });
  }
  return parseInlineValue(state, lineIdx, col, dashIndent);
}
/** @param {BlockState} state @param {number} indent @returns {YamlSeq} */
function parseBlockSeq(state, indent) {
  const startLine = state.line + 1;
  /** @type {YamlNode[]} */
  const items = [];
  while (skipIgnorableLines(state)) {
    const lineIdx = state.line;
    const line = state.lines[lineIdx] ?? "";
    if (leadingSpaces(line) !== indent || !isSeqLine(line, indent)) {
      break;
    }
    items.push(parseSeqItem(state, lineIdx, indent));
  }
  return { kind: "seq", items, line: startLine };
}
/** @param {BlockState} state @param {number} indent @returns {YamlNode} */
function parseBlockNode(state, indent) {
  const line = state.lines[state.line] ?? "";
  if (line[indent] === "{" || line[indent] === "[") {
    const cur = { lines: state.lines, line: state.line, col: indent };
    const node = parseFlowValue(cur);
    state.line = cur.line + 1;
    return node;
  }
  if (isSeqLine(line, indent)) {
    return parseBlockSeq(state, indent);
  }
  return splitBlockKeyValue(line, indent) !== null
    ? parseBlockMap(state, indent)
    : parseInlineValue(state, state.line, indent, indent);
}

/** @param {string} uses @param {boolean} allowMain @returns {string | null} */
function validateUsesValue(uses, allowMain) {
  if (uses === "") {
    return "empty uses reference";
  }
  if (uses.startsWith("./")) {
    return LOCAL_USES_RE.test(uses) ? null : `invalid local workflow/action path "${uses}"`;
  }
  if (uses.startsWith("docker://")) {
    return DOCKER_USES_RE.test(uses) ? null : `docker:// action "${uses}" ${SHA256_MSG}`;
  }
  if ((allowMain && FIRST_PARTY_WORKFLOW_RE.test(uses)) || THIRD_PARTY_SHA_USES_RE.test(uses)) {
    return null;
  }
  if (uses.includes("@main")) {
    return `unpinned @main reference "${uses}" is only permitted for fitchmultz/.github/.github/workflows/<name>.yml@main`;
  }
  return `action/workflow "${uses}" must be pinned to a full 40-character lowercase hex commit SHA`;
}

/** @param {string} file @param {YamlMapEntry} entry @param {boolean} allowMain @param {Violation[]} out */
function checkUsesEntry(file, entry, allowMain, out) {
  if (entry.value.kind !== "scalar") {
    fail(out, file, entry.keyLine, "uses value must be a string scalar");
    return;
  }
  const error = validateUsesValue(entry.value.value.trim(), allowMain);
  if (error !== null) {
    fail(out, file, entry.value.line, error);
  }
}

/** @param {string} file @param {string} label @param {YamlNode} node @param {number} line @param {Violation[]} out */
function checkContainerNode(file, label, node, line, out) {
  if (node.kind === "scalar") {
    const val = node.value.trim();
    if (!IMAGE_DIGEST_RE.test(val)) {
      fail(out, file, node.line, `${label} "${val}" ${SHA256_MSG}`);
    }
    return;
  }
  if (node.kind !== "map") {
    fail(out, file, line, `${label} must be a pinned image string or mapping`);
    return;
  }
  const images = node.entries.filter((e) => e.key === "image");
  if (images.length === 0) {
    fail(out, file, line, `${label} mapping must declare a pinned image`);
    return;
  }
  for (const img of images) {
    if (img.value.kind !== "scalar") {
      fail(out, file, img.keyLine, `${label}.image must be a string scalar`);
    } else if (!IMAGE_DIGEST_RE.test(img.value.value.trim())) {
      fail(out, file, img.value.line, `container image "${img.value.value.trim()}" ${SHA256_MSG}`);
    }
  }
}

/** @param {string} file @param {YamlNode} stepsNode @param {Violation[]} out */
function checkJobSteps(file, stepsNode, out) {
  if (stepsNode.kind !== "seq") {
    return;
  }
  for (const step of stepsNode.items) {
    if (step.kind !== "map") {
      continue;
    }
    for (const u of step.entries) {
      if (u.key === "uses") {
        checkUsesEntry(file, u, false, out);
      }
    }
  }
}

/** @param {string} file @param {YamlMap} jobMap @param {Violation[]} out */
function checkWorkflowJob(file, jobMap, out) {
  for (const entry of jobMap.entries) {
    if (entry.key === "uses") {
      checkUsesEntry(file, entry, true, out);
    } else if (entry.key === "steps") {
      checkJobSteps(file, entry.value, out);
    } else if (entry.key === "container") {
      checkContainerNode(file, "container", entry.value, entry.keyLine, out);
    } else if (entry.key === "services" && entry.value.kind === "map") {
      for (const svc of entry.value.entries) {
        checkContainerNode(file, `service "${svc.key}"`, svc.value, svc.keyLine, out);
      }
    }
  }
}

/** @param {string} root @param {string} filePath @param {Violation[]} out */
function checkWorkflowFile(root, filePath, out) {
  const file = relative(root, filePath).split(sep).join("/");
  const state = { lines: readFileSync(filePath, "utf8").split(/\r?\n/), line: 0 };
  /** @type {YamlNode | null} */
  let doc;
  try {
    doc = skipIgnorableLines(state)
      ? parseBlockNode(state, leadingSpaces(state.lines[state.line] ?? ""))
      : null;
  } catch (error) {
    const line = error instanceof YamlParseError ? error.line : 1;
    fail(
      out,
      file,
      line,
      `YAML parse error: ${error instanceof Error ? error.message : String(error)}`,
    );
    return;
  }
  if (doc === null || doc.kind !== "map") {
    fail(out, file, 1, "workflow root must be a YAML mapping");
    return;
  }
  for (const jobsEntry of doc.entries.filter((e) => e.key === "jobs")) {
    if (jobsEntry.value.kind === "map") {
      for (const jobEntry of jobsEntry.value.entries) {
        if (jobEntry.value.kind === "map") {
          checkWorkflowJob(file, jobEntry.value, out);
        }
      }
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
  for (const name of files) {
    checkWorkflowFile(root, join(dir, name), out);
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

/** @param {string} content @returns {{ line: number, text: string }[]} */
function parseDockerfileInstructions(content) {
  /** @type {{ line: number, text: string }[]} */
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

/** @param {string} input @returns {string[][]} */
function splitShellSegments(input) {
  /** @type {string[][]} */
  const segments = [];
  /** @type {string[]} */
  let args = [];
  let word = "";
  let hasWord = false;
  const flushWord = () => {
    if (hasWord) {
      args.push(word);
      word = "";
      hasWord = false;
    }
  };
  for (const match of input.matchAll(SHELL_TOKEN_RE)) {
    const [, single, dbl, sepTok, ws, plain] = match;
    if (ws !== undefined) {
      flushWord();
    } else if (sepTok !== undefined) {
      flushWord();
      if (args.length > 0) {
        segments.push(args);
        args = [];
      }
    } else {
      word += single ?? (dbl ?? plain ?? "").replace(/\\(.)/g, "$1");
      hasWord = true;
    }
  }
  flushWord();
  if (args.length > 0) {
    segments.push(args);
  }
  return segments;
}

/** @param {string} file @param {{ line: number, text: string }} inst @param {Set<string>} aliases @param {Violation[]} out */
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

/** @param {string} file @param {{ line: number, text: string }} inst @param {Set<string>} aliases @param {Violation[]} out */
function checkDockerfileCopyFrom(file, inst, aliases, out) {
  const copyMatch = /^COPY\s+(.+)$/i.exec(inst.text);
  if (copyMatch === null) {
    return false;
  }
  for (const token of splitShellSegments(copyMatch[1] ?? "")[0] ?? []) {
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

/** @param {string[]} args @param {number} [depth] @returns {string[][]} */
function unwrapCommandSegment(args, depth = 0) {
  if (depth > 3 || args.length === 0) {
    return [];
  }
  let idx = 0;
  while (idx < args.length && ENV_ASSIGN_RE.test(args[idx] ?? "")) {
    idx += 1;
  }
  const cmd = args[idx] ?? "";
  if (cmd === "env") {
    return unwrapCommandSegment(args.slice(skipEnvArgs(args, idx + 1)), depth + 1);
  }
  if (SHELL_BINS.has(cmd) && args[idx + 1] === "-c") {
    return splitShellSegments(args[idx + 2] ?? "").flatMap((seg) =>
      unwrapCommandSegment(seg, depth + 1),
    );
  }
  return idx < args.length ? [args.slice(idx)] : [];
}

/** @param {string} runText @returns {string[][]} */
function extractRunSegments(runText) {
  const body = runText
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
        return unwrapCommandSegment(parsed);
      }
    } catch {
      // Fall through to shell-form parsing.
    }
  }
  return splitShellSegments(body).flatMap((seg) => unwrapCommandSegment(seg));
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
/** @param {string} file @param {{ line: number, text: string }} inst @param {string | null} pm @param {Violation[]} out */
function checkDockerfileRun(file, inst, pm, out) {
  if (!/^RUN\b/i.test(inst.text)) {
    return false;
  }
  let foundExact = false;
  for (const seg of extractRunSegments(inst.text)) {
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
  const parsed = parseArgs(process.argv);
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

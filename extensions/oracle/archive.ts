import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream, type Stats } from "node:fs";
import { lstat, mkdir, readdir, realpath, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join, posix, relative, resolve, sep } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { createGzip, createZstdCompress } from "node:zlib";
import { packTar } from "modern-tar/fs";
import { hasErrorCode, isRecord, type OracleArchiveFormat } from "./config.ts";
import { syncDirectory } from "./persistence.ts";

const execFileAsync = promisify(execFile);

const ALWAYS_EXCLUDED_DIR_NAMES = new Set([
  ".git",
  ".hg",
  ".svn",
  ".pi",
  ".oracle-context",
  ".cursor",
  ".artifacts",
  ".crabbox",
  "node_modules",
  "target",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".tox",
  ".nox",
  ".hypothesis",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  ".parcel-cache",
  ".cache",
  ".gradle",
  ".terraform",
  "DerivedData",
  ".build",
  ".pnpm-store",
  ".serverless",
  ".aws-sam",
  "secrets",
  ".secrets",
]);

const ROOT_EXCLUDED_DIR_NAMES = new Set([
  "coverage",
  "htmlcov",
  "tmp",
  "temp",
  ".tmp",
  "dist",
  "build",
  "out",
]);

const ALWAYS_EXCLUDED_FILE_NAMES = new Set([
  ".coverage",
  ".DS_Store",
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".scratchpad.md",
  "Thumbs.db",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  "id_rsa",
]);

const ALWAYS_EXCLUDED_FILE_PATTERNS: readonly RegExp[] = [
  /\.(?:pem|key|p12|pfx|jks|keystore|pyc|pyd|pyo|tsbuildinfo|tfstate)$/i,
  /\.tfstate\./i,
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/,
  /\.(?:sqlite|sqlite3|db)(?:-(?:wal|shm|journal))?$/i,
];

const ALLOWED_ENV_TEMPLATES = new Set([
  ".env.dist",
  ".env.example",
  ".env.sample",
  ".env.template",
  ".env.defaults",
]);

interface ArchiveDirectorySummary {
  path: string;
  rawBytes: number;
  fileCount: number;
}

interface CreateArchiveOptions {
  cwd: string;
  files: readonly string[];
  format: OracleArchiveFormat;
  maxBytes: number;
  outputPath: string;
  signal?: AbortSignal;
}

interface CreateArchiveResult {
  archivePath: string;
  format: OracleArchiveFormat;
  bytes: number;
  rawBytes: number;
  fileCount: number;
  sha256: string;
  includedPaths: string[];
  excludedCount: number;
}

export class OracleArchiveTooLargeError extends Error {
  readonly code = "archive_too_large";
  readonly archiveBytes: number;
  readonly maxBytes: number;
  readonly fileCount: number;
  readonly topDirectories: ArchiveDirectorySummary[];

  constructor(args: {
    archiveBytes: number;
    maxBytes: number;
    fileCount: number;
    topDirectories: ArchiveDirectorySummary[];
  }) {
    const limitMiB = (args.maxBytes / (1024 * 1024)).toFixed(1);
    const summary = args.topDirectories
      .slice(0, 6)
      .map(
        (entry) =>
          `${entry.path} (${(entry.rawBytes / (1024 * 1024)).toFixed(1)} MiB, ${entry.fileCount} files)`,
      )
      .join(", ");
    super(
      `Archive exceeds the ${limitMiB} MiB provider limit. ` +
        `Compression stopped at ${args.archiveBytes} bytes, a lower bound on the full archive size.` +
        (summary !== "" ? ` Largest paths: ${summary}` : ""),
    );
    this.name = "OracleArchiveTooLargeError";
    this.archiveBytes = args.archiveBytes;
    this.maxBytes = args.maxBytes;
    this.fileCount = args.fileCount;
    this.topDirectories = args.topDirectories;
  }
}

function toPosixPath(value: string): string {
  return value.split(sep).join(posix.sep);
}

function isInsideRoot(rootReal: string, candidateReal: string): boolean {
  if (candidateReal === rootReal) {
    return true;
  }
  return candidateReal.startsWith(rootReal.endsWith(sep) ? rootReal : `${rootReal}${sep}`);
}

function isExcludedFileName(name: string): boolean {
  return (
    ALWAYS_EXCLUDED_FILE_NAMES.has(name) ||
    ALWAYS_EXCLUDED_FILE_PATTERNS.some((pattern) => pattern.test(name))
  );
}

export function isExcludedRelativePath(relPosixPath: string, isDirectory = false): boolean {
  const segments = relPosixPath.split("/").filter(Boolean);
  const root = segments[0];
  if (root === undefined) {
    return false;
  }
  if (ROOT_EXCLUDED_DIR_NAMES.has(root)) {
    return true;
  }

  for (const [i, segment] of segments.entries()) {
    if (ALWAYS_EXCLUDED_DIR_NAMES.has(segment)) {
      return true;
    }
    if (segment === ".yarn" && segments[i + 1] === "cache") {
      return true;
    }
    if (!ALLOWED_ENV_TEMPLATES.has(segment.toLowerCase()) && /^\.env(?:\..+)?$/i.test(segment)) {
      return true;
    }
  }
  const leaf = segments.at(-1);
  return !isDirectory && leaf !== undefined && isExcludedFileName(leaf);
}

function gitErrorText(error: unknown): string {
  return isRecord(error) && typeof error["stderr"] === "string" ? error["stderr"] : "";
}

function gitUnavailable(error: unknown): boolean {
  return (
    hasErrorCode(error, "ENOENT") ||
    (isRecord(error) &&
      error["code"] === 128 &&
      /fatal: (?:not a git repository|detected dubious ownership|unsafe repository)\b/.test(
        gitErrorText(error),
      ))
  );
}

async function whenPresent<T>(operation: Promise<T>): Promise<T | undefined> {
  try {
    return await operation;
  } catch (error) {
    if (!hasErrorCode(error, "ENOENT")) {
      throw error;
    }
    return undefined;
  }
}

async function listGitFiles(
  cwd: string,
  signal?: AbortSignal,
  relTarget?: string,
): Promise<string[] | undefined> {
  try {
    const args = ["ls-files", "-z", "--cached", "--others", "--exclude-standard"];
    if (relTarget !== undefined && relTarget !== "") {
      args.push("--", relTarget);
    }
    const { stdout } = await execFileAsync("git", args, {
      cwd,
      encoding: "utf8",
      env: { ...process.env, LC_ALL: "C" },
      maxBuffer: 64 * 1024 * 1024,
      signal,
    });
    return stdout.split("\0").filter(Boolean);
  } catch (error) {
    if (signal?.aborted !== true && gitUnavailable(error)) {
      return undefined;
    }
    throw new Error(`Could not list Git files in ${cwd}.`, { cause: error });
  }
}

type GitIgnoreChecker = (absPath: string) => Promise<boolean>;

function createGitIgnoreChecker(rootReal: string, signal?: AbortSignal): GitIgnoreChecker {
  const cache = new Map<string, boolean>();
  return async (absPath: string): Promise<boolean> => {
    const cached = cache.get(absPath);
    if (cached !== undefined) {
      return cached;
    }
    // Check the outer project and the nearest Git checkout for an ignored symlink target.
    for (const cwd of new Set([rootReal, dirname(absPath)])) {
      const rel = relative(cwd, absPath);
      if (rel === "") {
        continue;
      }
      try {
        await execFileAsync("git", ["check-ignore", "--quiet", "--", rel], {
          cwd,
          encoding: "utf8",
          env: { ...process.env, LC_ALL: "C" },
          signal,
        });
        cache.set(absPath, true);
        return true;
      } catch (error) {
        const exitCode = isRecord(error) ? error["code"] : undefined;
        // An outer checkout cannot answer for paths inside a submodule.
        if (
          signal?.aborted !== true &&
          (gitUnavailable(error) ||
            exitCode === 1 ||
            (exitCode === 128 && /fatal: Pathspec .* is in submodule\b/.test(gitErrorText(error))))
        ) {
          continue;
        }
        throw new Error(`Could not check Git ignores for ${absPath}.`, { cause: error });
      }
    }
    cache.set(absPath, false);
    return false;
  };
}

interface ArchiveFile {
  relPath: string;
  absPath: string;
  size: number;
}

class ArchiveSelection {
  readonly root: string;
  readonly signal: AbortSignal | undefined;
  readonly isGitIgnored: GitIgnoreChecker;
  private readonly candidates = new Map<string, number | "link" | "excluded" | undefined>();
  readonly files: ArchiveFile[] = [];
  excludedCount = 0;

  constructor(root: string, signal?: AbortSignal) {
    this.root = root;
    this.signal = signal;
    this.isGitIgnored = createGitIgnoreChecker(root, signal);
  }

  async collect(inputs: readonly string[]): Promise<void> {
    for (const rawInput of inputs) {
      if (this.signal?.aborted === true) {
        throw new Error("Archive creation aborted");
      }
      const trimmed = rawInput.trim();
      if (trimmed !== "") {
        await this.selectInput(rawInput, resolve(this.root, trimmed));
      }
    }
    for (const path of Array.from(this.candidates.keys()).sort((a, b) => a.localeCompare(b))) {
      if (this.signal?.aborted === true) {
        throw new Error("Archive creation aborted");
      }
      await this.resolveFile(path);
    }
  }

  private async selectInput(rawInput: string, absCandidate: string): Promise<void> {
    let candidateLstat: Stats;
    try {
      candidateLstat = await lstat(absCandidate);
    } catch (error) {
      const operation = hasErrorCode(error, "ENOENT") ? "not found" : "could not be inspected";
      throw new Error(`Archive input ${operation}: ${rawInput}`, { cause: error });
    }
    const candidateReal = await realpath(absCandidate).catch((error: unknown) => {
      throw new Error(`Archive input could not be resolved: ${rawInput}`, { cause: error });
    });
    if (!isInsideRoot(this.root, candidateReal)) {
      throw new Error(`Archive input escapes project root: ${rawInput}`);
    }

    const relToRoot = toPosixPath(relative(this.root, candidateReal));
    const requestedRel = toPosixPath(relative(this.root, absCandidate));
    const isLink = candidateLstat.isSymbolicLink();
    const isDirectory =
      candidateLstat.isDirectory() || (isLink && (await stat(candidateReal)).isDirectory());
    const targetExcluded = isExcludedRelativePath(relToRoot, isDirectory);
    if (
      isExcludedRelativePath(requestedRel, candidateLstat.isDirectory()) ||
      targetExcluded ||
      (relToRoot !== "" &&
        candidateReal !== absCandidate &&
        (await this.isGitIgnored(candidateReal)))
    ) {
      this.candidates.set(targetExcluded ? relToRoot : requestedRel, "excluded");
      return;
    }

    if (isDirectory) {
      await this.selectDirectory(
        candidateReal,
        relToRoot,
        isLink && isInsideRoot(candidateReal, dirname(absCandidate)),
      );
      return;
    }
    this.selectFile(rawInput, relToRoot, candidateLstat);
  }

  private selectFile(rawInput: string, relToRoot: string, info: Stats): void {
    if (!info.isFile() && !info.isSymbolicLink()) {
      throw new Error(`Unsupported archive input type for ${rawInput}`);
    }
    if (relToRoot === "") {
      throw new Error(`Archive input must be a file or directory inside project root: ${rawInput}`);
    }
    // An explicit link is keyed by its resolved target, not the link we inspected.
    this.candidates.set(relToRoot, info.isSymbolicLink() ? undefined : info.size);
  }

  private async selectDirectory(
    candidateReal: string,
    relToRoot: string,
    linksToAncestor: boolean,
  ): Promise<void> {
    if (linksToAncestor) {
      this.excludedCount += 1;
      return;
    }
    const gitFiles = await listGitFiles(this.root, this.signal, relToRoot);
    if (gitFiles) {
      await this.walk(this.root, "", new Set(), gitFiles);
    } else {
      await this.walk(candidateReal, relToRoot, new Set());
    }
  }

  private checkCollection(): void {
    if (this.signal?.aborted === true) {
      throw new Error("Archive collection aborted");
    }
  }

  private async walk(
    dirReal: string,
    relPrefix: string,
    ancestors: ReadonlySet<string>,
    selectedEntries?: string[],
  ): Promise<void> {
    this.checkCollection();
    if (ancestors.has(dirReal)) {
      this.excludedCount += 1;
      return;
    }
    const nextAncestors = new Set(ancestors);
    nextAncestors.add(dirReal);

    // Each nested Git worktree has its own ignore rules and paths relative to its cwd.
    const entries =
      selectedEntries ??
      (await listGitFiles(dirReal, this.signal)) ??
      (await readdir(dirReal, { withFileTypes: true }));
    for (const entry of entries) {
      this.checkCollection();
      const entryRel = typeof entry === "string" ? entry.replace(/\/+$/, "") : entry.name;
      const rel = relPrefix !== "" ? `${relPrefix}/${entryRel}` : entryRel;
      // Git's path list does not tell us which entries are directories.
      if (isExcludedRelativePath(rel, typeof entry === "string" || entry.isDirectory())) {
        this.excludedCount += 1;
        continue;
      }
      await this.collectEntry(join(dirReal, entryRel), rel, nextAncestors);
    }
  }

  private async collectEntry(
    entryAbs: string,
    rel: string,
    ancestors: ReadonlySet<string>,
  ): Promise<void> {
    const entry = await whenPresent(lstat(entryAbs));
    if (!entry) {
      return;
    }
    if (entry.isDirectory()) {
      const entryReal = await realpath(entryAbs);
      if (!isInsideRoot(this.root, entryReal)) {
        throw new Error(`Directory escapes project root: ${rel}`);
      }
      if (isExcludedRelativePath(toPosixPath(relative(this.root, entryReal)), true)) {
        this.excludedCount += 1;
        return;
      }
      await this.walk(entryReal, rel, ancestors);
    } else if (isExcludedFileName(posix.basename(rel))) {
      this.excludedCount += 1;
    } else if (entry.isSymbolicLink()) {
      await this.collectLink(entryAbs, rel, ancestors);
    } else if (entry.isFile()) {
      this.candidates.set(rel, entry.size);
    }
  }

  private async collectLink(
    entryAbs: string,
    rel: string,
    ancestors: ReadonlySet<string>,
  ): Promise<void> {
    const target = await this.linkTarget(entryAbs, rel);
    if (target === undefined) {
      return;
    }
    const targetStat = await stat(target);
    if (targetStat.isDirectory()) {
      if (isInsideRoot(target, dirname(entryAbs)) || (await this.excludedTarget(target, true))) {
        this.excludedCount += 1;
        return;
      }
      await this.walk(target, rel, ancestors);
    } else if (targetStat.isFile()) {
      this.candidates.set(rel, "link");
    }
  }

  private async linkTarget(path: string, rel: string): Promise<string | undefined> {
    const target = await realpath(path).catch((error: unknown) => {
      if (
        hasErrorCode(error, "ENOENT") ||
        hasErrorCode(error, "ELOOP") ||
        hasErrorCode(error, "ENOTDIR")
      ) {
        return;
      }
      throw error;
    });
    if (target === undefined) {
      this.excludedCount += 1;
      return undefined;
    }
    if (!isInsideRoot(this.root, target)) {
      throw new Error(`Symlink escapes project root: ${rel}`);
    }
    return target;
  }

  private async excludedTarget(target: string, isDirectory = false): Promise<boolean> {
    return (
      isExcludedRelativePath(toPosixPath(relative(this.root, target)), isDirectory) ||
      this.isGitIgnored(target)
    );
  }

  private async resolveFile(relPath: string): Promise<void> {
    let candidate = this.candidates.get(relPath);
    if (candidate === "excluded") {
      this.excludedCount += 1;
      return;
    }
    const absPath = resolve(this.root, relPath);
    if (candidate === undefined) {
      const info = await whenPresent(lstat(absPath));
      if (!info || !(info.isFile() || info.isSymbolicLink())) {
        return;
      }
      candidate = info.isSymbolicLink() ? "link" : info.size;
    }
    if (candidate === "link") {
      await this.resolveLink(absPath, relPath);
    } else {
      const resolvedPath = await this.linkTarget(absPath, relPath);
      if (resolvedPath === undefined) {
        return;
      }
      if (resolvedPath !== absPath && (await this.excludedTarget(resolvedPath))) {
        this.excludedCount += 1;
        return;
      }
      this.files.push({ relPath, absPath: resolvedPath, size: candidate });
    }
  }

  private async resolveLink(absPath: string, relPath: string): Promise<void> {
    const target = await this.linkTarget(absPath, relPath);
    if (target === undefined) {
      return;
    }
    const targetStat = await stat(target);
    if (!targetStat.isFile()) {
      return;
    }
    if (await this.excludedTarget(target)) {
      this.excludedCount += 1;
      return;
    }
    this.files.push({ relPath, absPath: target, size: targetStat.size });
  }
}

function summarizeTopDirectories(
  files: ReadonlyArray<{ relPath: string; size: number }>,
): ArchiveDirectorySummary[] {
  const totals = new Map<string, { rawBytes: number; fileCount: number }>();
  for (const file of files) {
    const slash = file.relPath.indexOf("/");
    const bucket = slash === -1 ? file.relPath : file.relPath.slice(0, slash);
    const current = totals.get(bucket) ?? { rawBytes: 0, fileCount: 0 };
    current.rawBytes += file.size;
    current.fileCount += 1;
    totals.set(bucket, current);
  }
  return Array.from(totals.entries())
    .map(([path, info]) => ({ path, rawBytes: info.rawBytes, fileCount: info.fileCount }))
    .sort((a, b) =>
      a.rawBytes === b.rawBytes ? a.path.localeCompare(b.path) : b.rawBytes - a.rawBytes,
    )
    .slice(0, 12);
}

export async function createContextArchive(
  options: CreateArchiveOptions,
): Promise<CreateArchiveResult> {
  const { format, maxBytes, outputPath, signal } = options;
  if (options.files.length === 0) {
    throw new Error("At least one file or directory path is required to build a context archive.");
  }

  const selection = new ArchiveSelection(await realpath(options.cwd), signal);
  await selection.collect(options.files);
  const { files: resolvedFiles, excludedCount } = selection;
  if (resolvedFiles.length === 0) {
    throw new Error(
      "No archivable files matched the requested paths after safety and ignore exclusions.",
    );
  }

  await mkdir(dirname(outputPath), { recursive: true, mode: 0o700 });
  const tempPath = `${outputPath}.tmp-${process.pid}-${randomUUID()}`;
  const hash = createHash("sha256");
  let compressedBytes = 0;

  const meter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      compressedBytes += chunk.length;
      if (compressedBytes > maxBytes) {
        callback(
          new OracleArchiveTooLargeError({
            archiveBytes: compressedBytes,
            maxBytes,
            fileCount: resolvedFiles.length,
            topDirectories: summarizeTopDirectories(resolvedFiles),
          }),
        );
        return;
      }
      hash.update(chunk);
      callback(null, chunk);
    },
  });

  const tarSources = resolvedFiles.map((file) => ({
    type: "file" as const,
    source: file.absPath,
    target: file.relPath,
  }));

  try {
    const tarStream = packTar(tarSources, {
      // modern-tar checks this same lstat before recursing or opening a verified file handle.
      filter(path, info) {
        if (!info.isFile()) {
          throw new Error(`Archive input is no longer a regular file: ${path}`);
        }
        return true;
      },
    });
    const compressor = format === "tar.zst" ? createZstdCompress() : createGzip();
    const writer = createWriteStream(tempPath, { flags: "wx", mode: 0o600, flush: true });
    await pipeline(tarStream, compressor, meter, writer, { signal });
    signal?.throwIfAborted();
    await rename(tempPath, outputPath);
    await syncDirectory(dirname(outputPath));
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }

  const rawBytes = resolvedFiles.reduce((sum, file) => sum + file.size, 0);
  return {
    archivePath: outputPath,
    format,
    bytes: compressedBytes,
    rawBytes,
    fileCount: resolvedFiles.length,
    sha256: hash.digest("hex"),
    includedPaths: resolvedFiles.map((file) => file.relPath),
    excludedCount,
  };
}

export function archiveFilenameForJob(jobId: string, format: OracleArchiveFormat): string {
  const safeId = basename(jobId).replace(/[^A-Za-z0-9._-]/g, "_");
  return `context-${safeId}.${format}`;
}

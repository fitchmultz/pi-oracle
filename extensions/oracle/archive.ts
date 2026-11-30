import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { lstat, mkdir, readdir, realpath, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join, posix, relative, resolve, sep } from "node:path";
import { PassThrough } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { createGzip, createZstdCompress } from "node:zlib";
import { packTar } from "modern-tar/fs";
import type { OracleArchiveFormat } from "./config.ts";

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

const ROOT_EXCLUDED_DIR_NAMES = new Set(["coverage", "htmlcov", "tmp", "temp", ".tmp", "dist", "build", "out"]);

const ALWAYS_EXCLUDED_FILE_NAMES = new Set([
  ".coverage",
  ".DS_Store",
  ".env",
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
  /^\.env(?:\..+)?$/i,
  /\.(?:pem|key|p12|pfx|jks|keystore|pyc|pyd|pyo|tsbuildinfo|tfstate)$/i,
  /\.tfstate\./i,
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/,
  /\.(?:sqlite|sqlite3|db)(?:-(?:wal|shm|journal))?$/i,
];

const ALLOWED_ENV_TEMPLATES = new Set([".env.dist", ".env.example", ".env.sample", ".env.template", ".env.defaults"]);

export interface ArchiveDirectorySummary {
  path: string;
  rawBytes: number;
  fileCount: number;
}

export interface CreateArchiveOptions {
  cwd: string;
  files: readonly string[];
  format: OracleArchiveFormat;
  maxBytes: number;
  outputPath: string;
  signal?: AbortSignal;
}

export interface CreateArchiveResult {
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
    const actualMiB = (args.archiveBytes / (1024 * 1024)).toFixed(1);
    const limitMiB = (args.maxBytes / (1024 * 1024)).toFixed(1);
    const summary = args.topDirectories
      .slice(0, 6)
      .map((entry) => `${entry.path} (${(entry.rawBytes / (1024 * 1024)).toFixed(1)} MiB, ${entry.fileCount} files)`)
      .join(", ");
    super(
      `Archive is ${actualMiB} MiB, exceeding the ${limitMiB} MiB provider limit`
      + (summary ? `. Largest paths: ${summary}` : "."),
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
  if (candidateReal === rootReal) return true;
  return candidateReal.startsWith(rootReal.endsWith(sep) ? rootReal : `${rootReal}${sep}`);
}

export function isExcludedRelativePath(relPosixPath: string): boolean {
  const segments = relPosixPath.split("/").filter(Boolean);
  if (segments.length === 0) return false;
  if (ROOT_EXCLUDED_DIR_NAMES.has(segments[0]!)) return true;

  for (let i = 0; i < segments.length; i += 1) {
    if (ALWAYS_EXCLUDED_DIR_NAMES.has(segments[i]!)) return true;
    if (segments[i] === ".yarn" && segments[i + 1] === "cache") return true;
  }

  const leaf = segments[segments.length - 1]!;
  if (ALLOWED_ENV_TEMPLATES.has(leaf.toLowerCase())) return false;
  if (ALWAYS_EXCLUDED_FILE_NAMES.has(leaf)) return true;
  return ALWAYS_EXCLUDED_FILE_PATTERNS.some((pattern) => pattern.test(leaf));
}

async function listGitFiles(cwd: string, relTarget: string, signal?: AbortSignal): Promise<string[] | undefined> {
  try {
    const args = ["ls-files", "-z", "--cached", "--others", "--exclude-standard"];
    if (relTarget && relTarget !== ".") args.push("--", relTarget);
    const { stdout } = await execFileAsync("git", args, {
      cwd,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      signal,
    });
    return stdout.split("\0").filter(Boolean);
  } catch (error) {
    if (signal?.aborted) throw error;
    return undefined;
  }
}

type GitIgnoreChecker = (relPath: string) => Promise<boolean>;

function createGitIgnoreChecker(rootReal: string, signal?: AbortSignal): GitIgnoreChecker {
  const cache = new Map<string, boolean>();
  return async (relPath: string): Promise<boolean> => {
    const normalized = toPosixPath(relPath).replace(/^\/+|\/+$/g, "");
    if (!normalized || normalized === ".") return false;
    const cached = cache.get(normalized);
    if (cached !== undefined) return cached;
    try {
      await execFileAsync("git", ["check-ignore", "--quiet", "--", normalized], {
        cwd: rootReal,
        encoding: "utf8",
        signal,
      });
      cache.set(normalized, true);
      return true;
    } catch (error) {
      if (signal?.aborted) throw error;
      // git check-ignore exits 1 when not ignored, 128 outside a git repo.
      cache.set(normalized, false);
      return false;
    }
  };
}

interface WalkGitIgnoreOptions {
  /** Applied to regular files/dirs encountered directly in the walked tree. */
  checkEntryGitIgnore?: GitIgnoreChecker;
  /** Applied to followed symlink targets (and upgraded to entry checks inside symlinked dirs). */
  checkSymlinkGitIgnore?: GitIgnoreChecker;
}

async function walkDirectory(
  rootReal: string,
  dirAbs: string,
  relPrefix: string,
  out: Set<string>,
  ancestorRealDirs: ReadonlySet<string>,
  signal?: AbortSignal,
  gitIgnore?: WalkGitIgnoreOptions,
): Promise<void> {
  if (signal?.aborted) throw new Error("Archive collection aborted");
  const dirReal = await realpath(dirAbs);
  if (!isInsideRoot(rootReal, dirReal)) {
    throw new Error(`Directory escapes project root: ${relPrefix || dirAbs}`);
  }
  if (ancestorRealDirs.has(dirReal)) return;
  const nextAncestors = new Set(ancestorRealDirs);
  nextAncestors.add(dirReal);

  const entryIgnore = gitIgnore?.checkEntryGitIgnore;
  const symlinkIgnore = gitIgnore?.checkSymlinkGitIgnore ?? entryIgnore;
  const entries = await readdir(dirReal, { withFileTypes: true });
  for (const entry of entries) {
    if (signal?.aborted) throw new Error("Archive collection aborted");
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    const entryRealRel = toPosixPath(relative(rootReal, join(dirReal, entry.name)));
    if (entry.isDirectory()) {
      if (ALWAYS_EXCLUDED_DIR_NAMES.has(entry.name) || (!relPrefix && ROOT_EXCLUDED_DIR_NAMES.has(entry.name))) {
        continue;
      }
      if (entryIgnore && entryRealRel && (await entryIgnore(entryRealRel))) continue;
      await walkDirectory(rootReal, join(dirReal, entry.name), rel, out, nextAncestors, signal, gitIgnore);
      continue;
    }
    if (entry.isSymbolicLink()) {
      const linkAbs = join(dirReal, entry.name);
      let targetReal: string;
      try {
        targetReal = await realpath(linkAbs);
      } catch {
        continue;
      }
      if (!isInsideRoot(rootReal, targetReal)) {
        throw new Error(`Symlink escapes project root: ${rel}`);
      }
      const targetStat = await stat(targetReal);
      const targetRel = toPosixPath(relative(rootReal, targetReal));
      if (targetRel && isExcludedRelativePath(targetRel)) continue;
      if (symlinkIgnore && targetRel && (await symlinkIgnore(targetRel))) continue;
      if (targetStat.isDirectory()) {
        if (isExcludedRelativePath(rel)) continue;
        const targetIgnore: WalkGitIgnoreOptions | undefined = symlinkIgnore
          ? { checkEntryGitIgnore: symlinkIgnore, checkSymlinkGitIgnore: symlinkIgnore }
          : undefined;
        await walkDirectory(rootReal, targetReal, rel, out, nextAncestors, signal, targetIgnore);
      } else if (targetStat.isFile()) {
        out.add(rel);
      }
      continue;
    }
    if (entry.isFile()) {
      if (entryIgnore && entryRealRel && (await entryIgnore(entryRealRel))) continue;
      out.add(rel);
    }
  }
}

function summarizeTopDirectories(files: ReadonlyArray<{ relPath: string; size: number }>): ArchiveDirectorySummary[] {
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
    .sort((a, b) => b.rawBytes - a.rawBytes || a.path.localeCompare(b.path))
    .slice(0, 12);
}

export async function createContextArchive(options: CreateArchiveOptions): Promise<CreateArchiveResult> {
  const { format, maxBytes, outputPath, signal } = options;
  if (!options.files || options.files.length === 0) {
    throw new Error("At least one file or directory path is required to build a context archive.");
  }

  const rootReal = await realpath(options.cwd);
  const candidateRelPaths = new Set<string>();
  const emptyAncestors = new Set<string>();
  let excludedCount = 0;
  let isGitIgnored: GitIgnoreChecker | undefined;

  for (const rawInput of options.files) {
    if (signal?.aborted) throw new Error("Archive creation aborted");
    const trimmed = rawInput.trim();
    if (!trimmed) continue;

    const absCandidate = resolve(rootReal, trimmed);
    const candidateLstat = await lstat(absCandidate).catch(() => {
      throw new Error(`Archive input not found: ${rawInput}`);
    });
    const candidateReal = await realpath(absCandidate).catch(() => {
      throw new Error(`Archive input could not be resolved: ${rawInput}`);
    });
    if (!isInsideRoot(rootReal, candidateReal)) {
      throw new Error(`Archive input escapes project root: ${rawInput}`);
    }

    const relToRoot = toPosixPath(relative(rootReal, candidateReal));
    const isDir = candidateLstat.isDirectory() || (candidateLstat.isSymbolicLink() && (await stat(candidateReal)).isDirectory());
    if (isDir) {
      const gitFiles = await listGitFiles(rootReal, relToRoot || ".", signal);
      if (gitFiles) {
        isGitIgnored ??= createGitIgnoreChecker(rootReal, signal);
        for (const gitRel of gitFiles) {
          const cleanRel = gitRel.replace(/\/+$/, "");
          if (!cleanRel) continue;
          const entryAbs = resolve(rootReal, cleanRel);
          const entryLstat = await lstat(entryAbs).catch(() => undefined);
          if (!entryLstat) continue;
          if (entryLstat.isDirectory()) {
            // Nested git repositories and submodules are returned as directory entries by git ls-files.
            // Keep regular nested-repo files governed by their own tree while blocking symlinks into outer gitignored paths.
            if (isExcludedRelativePath(cleanRel)) {
              excludedCount += 1;
              continue;
            }
            await walkDirectory(rootReal, entryAbs, cleanRel, candidateRelPaths, emptyAncestors, signal, {
              checkSymlinkGitIgnore: isGitIgnored,
            });
            continue;
          }
          if (entryLstat.isSymbolicLink()) {
            let targetReal: string;
            try {
              targetReal = await realpath(entryAbs);
            } catch {
              excludedCount += 1;
              continue;
            }
            if (!isInsideRoot(rootReal, targetReal)) {
              throw new Error(`Symlink escapes project root: ${cleanRel}`);
            }
            const targetStat = await stat(targetReal);
            const targetRel = toPosixPath(relative(rootReal, targetReal));
            if (targetRel && (isExcludedRelativePath(targetRel) || (await isGitIgnored(targetRel)))) {
              excludedCount += 1;
              continue;
            }
            if (targetStat.isDirectory()) {
              if (isExcludedRelativePath(cleanRel)) {
                excludedCount += 1;
                continue;
              }
              await walkDirectory(rootReal, targetReal, cleanRel, candidateRelPaths, emptyAncestors, signal, {
                checkEntryGitIgnore: isGitIgnored,
                checkSymlinkGitIgnore: isGitIgnored,
              });
              continue;
            }
          }
          candidateRelPaths.add(cleanRel);
        }
      } else {
        await walkDirectory(rootReal, candidateReal, relToRoot, candidateRelPaths, emptyAncestors, signal);
      }
    } else if (candidateLstat.isFile() || candidateLstat.isSymbolicLink()) {
      if (!relToRoot) throw new Error(`Archive input must be a file or directory inside project root: ${rawInput}`);
      candidateRelPaths.add(relToRoot);
    } else {
      throw new Error(`Unsupported archive input type for ${rawInput}`);
    }
  }

  const resolvedFiles: Array<{ relPath: string; absPath: string; size: number }> = [];
  for (const relPath of Array.from(candidateRelPaths).sort((a, b) => a.localeCompare(b))) {
    if (signal?.aborted) throw new Error("Archive creation aborted");
    if (isExcludedRelativePath(relPath)) {
      excludedCount += 1;
      continue;
    }

    const absPath = resolve(rootReal, relPath);
    let linkStat;
    try {
      linkStat = await lstat(absPath);
    } catch {
      continue;
    }
    if (linkStat.isSymbolicLink()) {
      let targetReal: string;
      try {
        targetReal = await realpath(absPath);
      } catch {
        excludedCount += 1;
        continue;
      }
      if (!isInsideRoot(rootReal, targetReal)) {
        throw new Error(`Symlink escapes project root: ${relPath}`);
      }
      const targetStat = await stat(targetReal);
      if (!targetStat.isFile()) continue;
      const targetRel = toPosixPath(relative(rootReal, targetReal));
      if (targetRel && (isExcludedRelativePath(targetRel) || (isGitIgnored && (await isGitIgnored(targetRel))))) {
        excludedCount += 1;
        continue;
      }
      resolvedFiles.push({ relPath, absPath: targetReal, size: targetStat.size });
      continue;
    }
    if (!linkStat.isFile()) continue;
    resolvedFiles.push({ relPath, absPath, size: linkStat.size });
  }

  if (resolvedFiles.length === 0) {
    throw new Error("No archivable files matched the requested paths after safety and ignore exclusions.");
  }

  await mkdir(dirname(outputPath), { recursive: true, mode: 0o700 });
  const tempPath = `${outputPath}.tmp-${process.pid}-${Date.now()}`;
  const hash = createHash("sha256");
  let compressedBytes = 0;

  const meter = new PassThrough();
  meter.on("data", (chunk: Buffer) => {
    compressedBytes += chunk.length;
    hash.update(chunk);
  });

  const tarSources = resolvedFiles.map((file) => ({
    type: "file" as const,
    source: file.absPath,
    target: file.relPath,
  }));

  try {
    const tarStream = packTar(tarSources);
    const compressor = format === "tar.zst" ? createZstdCompress() : createGzip();
    const writer = createWriteStream(tempPath, { mode: 0o600 });
    await pipeline(tarStream, compressor, meter, writer, { signal });
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }

  if (compressedBytes > maxBytes) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw new OracleArchiveTooLargeError({
      archiveBytes: compressedBytes,
      maxBytes,
      fileCount: resolvedFiles.length,
      topDirectories: summarizeTopDirectories(resolvedFiles),
    });
  }

  await rename(tempPath, outputPath);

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

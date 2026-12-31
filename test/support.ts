import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs, { mkdtemp, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Mock, TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

import { getProcessIdentity } from "../extensions/oracle/process.ts";

export async function verifiedStartToken(pid: number): Promise<string> {
  const identity = await getProcessIdentity(pid);
  assert.equal(identity.status, "verified");
  return identity.token;
}

export function failPartialWrite(t: TestContext): void {
  const open = fs.open;
  t.mock.method(fs, "open", async (...args: Parameters<typeof open>) => {
    const file = await open(...args);
    if (args[1] === "wx") {
      const write = file.writeFile.bind(file);
      t.mock.method(file, "writeFile", async () => {
        await write("partial");
        throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      });
    }
    return file;
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
}

export async function testDir(t: TestContext, prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

export async function oracleDir(t: TestContext, prefix: string): Promise<string> {
  const root = await testDir(t, prefix);
  setTestEnv(t, "PI_ORACLE_JOBS_DIR", join(root, "jobs"));
  setTestEnv(t, "PI_ORACLE_DATA_DIR", join(root, "data"));
  return root;
}

export function setTestEnv(t: TestContext, name: string, value: string | undefined): void {
  const previous = process.env[name];
  const set = (next: string | undefined) => {
    if (next === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = next;
    }
  };
  set(value);
  t.after(() => set(previous));
}

export function isolateBrowser(
  t: TestContext,
  home: string,
  options: { binary?: string; socketDir?: string } = {},
): void {
  for (const key of Object.keys(process.env)) {
    if (key.toUpperCase().startsWith("AGENT_BROWSER_") && key !== "AGENT_BROWSER_SOCKET_DIR") {
      setTestEnv(t, key, undefined);
    }
  }
  setTestEnv(t, "HOME", home);
  setTestEnv(t, "USERPROFILE", home);
  setTestEnv(t, "PI_ORACLE_DATA_DIR", join(home, "data"));
  setTestEnv(t, "PI_ORACLE_AGENT_BROWSER_BIN", options.binary);
  setTestEnv(t, "AGENT_BROWSER_SOCKET_DIR", options.socketDir);
}

export function expectRecord(value: unknown): asserts value is Record<string, unknown> {
  assert.ok(typeof value === "object" && value !== null && !Array.isArray(value));
}

export function parseRecord(text: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(text);
  expectRecord(parsed);
  return parsed;
}

// Watchers intentionally don't keep Node alive. The test owns the wait until delivery or timeout.
export async function withDeadline<T>(
  pending: Promise<T>,
  ms: number,
  onTimeout: () => T,
): Promise<T> {
  const controller = new AbortController();
  try {
    return await Promise.race([
      pending,
      sleep(ms, undefined, { signal: controller.signal }).then(onTimeout),
    ]);
  } finally {
    controller.abort();
  }
}

type QueryOptions = { timeout?: number; maxBuffer?: number; signal?: AbortSignal };
type StartTokenQuery = (
  file: string,
  args: string[],
  options: QueryOptions,
) => Promise<{ stdout: string; stderr: string }>;

export function mockStartTokenQuery(
  t: TestContext,
  platform: "darwin" | "win32",
  lookup: (options: QueryOptions, args: readonly string[]) => Promise<string>,
): Mock<StartTokenQuery> {
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  t.mock.property(process, "platform", platform);
  const query = t.mock.fn(async (_file: string, args: string[], options: QueryOptions) => ({
    stdout: await lookup(options, args),
    stderr: "",
  }));
  // Node uses the symbol at runtime, not the __promisify__ namespace in its declarations.
  const commands: {
    execFile: (...args: Parameters<typeof childProcess.execFile>) => childProcess.ChildProcess;
  } = childProcess;
  t.mock.property(
    commands,
    "execFile",
    Object.assign(
      () => {
        throw new Error("Expected promisified execFile");
      },
      { [promisify.custom]: query },
    ),
  );
  syncBuiltinESMExports();
  return query;
}

export function failedWatch(error: Error): NodeJS.AsyncIterator<never> {
  return {
    [Symbol.asyncIterator]() {
      return this;
    },
    async next() {
      throw error;
    },
    async [Symbol.asyncDispose]() {
      // The failed watch never opened a file descriptor.
    },
  };
}

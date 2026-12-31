import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import type { Mock, TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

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

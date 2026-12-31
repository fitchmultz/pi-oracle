import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import fs, { chmod, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  acquireExclusiveProcessLock,
  getProcessIdentity,
  isLockHeld,
  isTrackedProcessAlive,
  releaseExclusiveProcessLock,
  tryAcquireExclusiveProcessLock,
} from "../../extensions/oracle/process.ts";
import {
  failPartialWrite,
  verifiedStartToken,
  mockStartTokenQuery,
  parseRecord,
  setTestEnv,
  testDir,
} from "../support.ts";

await test("process start tokens stay UTC-normalized across time zones and reject mismatched or missing tokens", async (t) => {
  setTestEnv(t, "TZ", "UTC");
  const utc = await verifiedStartToken(process.pid);
  assert.ok(utc.length > 0);
  process.env["TZ"] = "America/Los_Angeles";
  assert.equal(await verifiedStartToken(process.pid), utc);

  if (process.platform !== "linux" && process.platform !== "win32") {
    assert.match(utc, /^ps-utc:/);
  }
  assert.equal(await isTrackedProcessAlive(process.pid, utc), true);
  assert.equal(await isTrackedProcessAlive(process.pid, "ps-utc:Thu Jan 1 00:00:00 1970"), false);
  assert.equal(await isTrackedProcessAlive(process.pid, undefined), false);
});

await test("a live POSIX lock stays exclusive when process identity is unavailable or lock content is malformed", async (t) => {
  let available = true;
  mockStartTokenQuery(t, "darwin", async () => {
    if (!available) {
      throw Object.assign(new Error("ps unavailable"), { code: "ENOENT" });
    }
    return "Thu Dec 10 20:00:00 2026\n";
  });

  const root = await testDir(t, "oracle-live-posix-lock-");
  const lockPath = join(root, "worker.lock");
  const acquired = await acquireExclusiveProcessLock(lockPath);
  assert.ok(acquired);
  assert.equal(acquired.startToken, "ps-utc:Thu Dec 10 20:00:00 2026");

  available = false;
  assert.deepEqual(await getProcessIdentity(process.pid), { status: "unavailable" });
  assert.equal(await isTrackedProcessAlive(process.pid, acquired.startToken), false);
  assert.equal(await acquireExclusiveProcessLock(lockPath), undefined);
  assert.deepEqual(JSON.parse(await readFile(lockPath, "utf8")), acquired);

  const newLock = join(root, "new.lock");
  await assert.rejects(acquireExclusiveProcessLock(newLock), /lock owner process identity/);
  assert.equal(existsSync(newLock), false);

  available = true;
  const malformed = { ...acquired, startToken: 12345 };
  await writeFile(lockPath, JSON.stringify(malformed));
  assert.equal(await acquireExclusiveProcessLock(lockPath), undefined);
  assert.deepEqual(JSON.parse(await readFile(lockPath, "utf8")), malformed);
});

await test("Windows identity lookup uses PowerShell with a bounded timeout and preserves locks when unavailable", async (t) => {
  let creationTime: string | undefined = "639000000000000001";
  const query = mockStartTokenQuery(t, "win32", async () => {
    await setImmediate();
    if (creationTime === undefined) {
      throw new Error("creation-time query failed");
    }
    return `${creationTime}\r\n`;
  });
  const root = await testDir(t, "oracle-win-lock-");

  const startToken = await verifiedStartToken(process.pid);
  assert.equal(startToken, "win32:639000000000000001");
  const firstQuery = query.mock.calls[0];
  assert.ok(firstQuery);
  const [file, , options] = firstQuery.arguments;
  assert.match(file, /\\powershell\.exe$/i);
  assert.equal(options.timeout, 3_000);
  assert.equal(await isTrackedProcessAlive(process.pid, startToken), true);
  assert.equal(await isTrackedProcessAlive(process.pid, "win32:639000000000000000"), false);

  creationTime = undefined;
  const lockPath = join(root, "worker.lock");
  for (const token of [startToken, undefined]) {
    assert.equal(await isTrackedProcessAlive(process.pid, token), false);
    await writeFile(
      lockPath,
      JSON.stringify({ pid: process.pid, startToken: token, nonce: "live-owner" }),
    );
    assert.equal(await acquireExclusiveProcessLock(lockPath), undefined);
    assert.equal(parseRecord(await readFile(lockPath, "utf8"))["nonce"], "live-owner");
  }
});

await test("concurrent stale-lock reclaim grants ownership to exactly one winner", async (t) => {
  const root = await testDir(t, "oracle-stale-lock-");
  const staleLockPath = join(root, "stale-race.lock");
  await writeFile(
    staleLockPath,
    JSON.stringify({
      pid: process.pid,
      startToken: "dead-old-token",
      nonce: "stale-1",
      acquiredAt: new Date().toISOString(),
    }),
  );

  const winners = (
    await Promise.all(Array.from({ length: 5 }, () => acquireExclusiveProcessLock(staleLockPath)))
  ).filter((entry): entry is NonNullable<typeof entry> => Boolean(entry));
  assert.equal(
    winners.length,
    1,
    "concurrent stale-lock reclaim must grant lock to exactly one winner",
  );
  assert.ok(winners[0]);
  await releaseExclusiveProcessLock(staleLockPath, winners[0].nonce);
});

await test("lock creation cleans up partially written temp files on write failure", async (t) => {
  const root = await testDir(t, "oracle-lock-partial-");
  failPartialWrite(t);
  await assert.rejects(acquireExclusiveProcessLock(join(root, "lock")), /disk full/);
  assert.deepEqual(await fs.readdir(root), []);
});

await test("tryAcquireExclusiveProcessLock distinguishes unreadable locks and only rejects unreadable reclaim mutex during dead-lock reclaim", async (t) => {
  const root = await testDir(t, "oracle-try-lock-");
  const lockPath = join(root, "admission.lock");
  const reclaimPath = `${lockPath}.reclaim`;

  await writeFile(reclaimPath, "{corrupt-reclaim");
  const uncontended = await tryAcquireExclusiveProcessLock(lockPath);
  assert.equal(uncontended.status, "acquired");
  assert.deepEqual(await tryAcquireExclusiveProcessLock(lockPath), { status: "held" });
  await releaseExclusiveProcessLock(lockPath, uncontended.lock.nonce);

  await writeFile(
    lockPath,
    JSON.stringify({
      pid: process.pid,
      startToken: "dead-old-token",
      nonce: "dead-owner",
      acquiredAt: new Date().toISOString(),
    }),
  );
  assert.deepEqual(await tryAcquireExclusiveProcessLock(lockPath), {
    status: "unreadable",
    path: reclaimPath,
  });
  assert.equal(existsSync(lockPath), true);
  assert.equal(existsSync(reclaimPath), true);

  await rm(reclaimPath, { force: true });
  await writeFile(lockPath, "{corrupt-lock");
  assert.deepEqual(await tryAcquireExclusiveProcessLock(lockPath), {
    status: "unreadable",
    path: lockPath,
  });
  assert.equal(existsSync(lockPath), true);
});

await test(
  "unreadable POSIX lock file (0o000) is treated as held and never reclaimed",
  { skip: process.platform === "win32" || process.getuid?.() === 0 },
  async (t) => {
    const root = await testDir(t, "oracle-unreadable-lock-");
    const lockPath = join(root, "worker.lock");
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(() => chmod(lockPath, 0o600).catch(() => undefined));

    await writeFile(
      lockPath,
      JSON.stringify({
        pid: process.pid,
        startToken: "dead-old-token",
        nonce: "dead-owner",
        acquiredAt: new Date().toISOString(),
      }),
    );
    await chmod(lockPath, 0o000);

    assert.equal(await isLockHeld(lockPath), true);
    assert.equal(await acquireExclusiveProcessLock(lockPath), undefined);

    await chmod(lockPath, 0o600);
    assert.equal(await isLockHeld(lockPath), false);
  },
);

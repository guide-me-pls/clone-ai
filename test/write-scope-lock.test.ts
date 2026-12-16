import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";

import { normalizeWriteResources, writeScopeLock } from "../src/core/write-scope-lock.ts";

async function tempDir(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "clone-write-lease-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function within<T>(promise: Promise<T>, message: string, ms = 1_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test("disjoint file scopes acquire concurrently while overlapping directories serialize", async (t) => {
  const root = await tempDir(t);
  const lockFile = join(root, "leases.sqlite3");
  const a = join(root, "src", "a.ts");
  const b = join(root, "src", "b.ts");
  const releaseA = await writeScopeLock.acquire(lockFile, [a]);
  t.after(() => releaseA());
  const releaseB = await within(writeScopeLock.acquire(lockFile, [b]), "disjoint scope was blocked");
  assert.equal(typeof releaseB, "function");
  await releaseB();

  let directoryAcquired = false;
  const pendingDirectory = writeScopeLock.acquire(lockFile, [join(root, "src")]).then((release) => {
    directoryAcquired = true;
    return release;
  });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(directoryAcquired, false, "the parent directory overlaps a.ts");
  await releaseA();
  const releaseDirectory = await within(pendingDirectory, "overlapping scope did not wake after release");
  await releaseDirectory();
});

test("a wildcard lease conflicts with every path and an aborted wait rejects", async (t) => {
  const root = await tempDir(t);
  const lockFile = join(root, "leases.sqlite3");
  const whole = await writeScopeLock.acquire(lockFile, ["*"]);
  t.after(() => whole());
  const controller = new AbortController();
  const waiting = writeScopeLock.acquire(lockFile, [join(root, "file.ts")], { signal: controller.signal });
  await new Promise((resolve) => setTimeout(resolve, 30));
  controller.abort(new Error("cancelled by test"));
  await assert.rejects(waiting, /cancelled by test/);
  await whole();
  const release = await within(writeScopeLock.acquire(lockFile, [join(root, "file.ts")]), "lease did not clear");
  await release();
});

test("a stale lease from a dead process is removed before granting a new one", async (t) => {
  const root = await tempDir(t);
  const lockFile = join(root, "leases.sqlite3");
  const resource = normalizeWriteResources([join(root, "src", "a.ts")])[0]!;
  const db = new DatabaseSync(lockFile);
  db.exec(`
    CREATE TABLE IF NOT EXISTS write_leases (
      token TEXT NOT NULL,
      pid INTEGER NOT NULL,
      resource TEXT NOT NULL,
      acquired_at TEXT NOT NULL
    );
  `);
  db.prepare("INSERT INTO write_leases (token, pid, resource, acquired_at) VALUES (?, ?, ?, ?)")
    .run("dead-token", 999_999, resource, new Date().toISOString());
  db.close();
  const release = await within(writeScopeLock.acquire(lockFile, [join(root, "src", "a.ts")]), "stale lease blocked acquisition", 2_000);
  await release();
  const check = new DatabaseSync(lockFile);
  try {
    const rows = check.prepare("SELECT token FROM write_leases").all() as unknown as Array<{ token: string }>;
    assert.equal(rows.some((row) => row.token === "dead-token"), false);
  } finally {
    check.close();
  }
});

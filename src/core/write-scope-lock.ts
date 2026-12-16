/**
 * Cross-process write leases keyed by file or directory scope.
 *
 * Two Workers editing disjoint files in one workspace may run together. Any
 * overlapping path, unscoped write, or whole-workspace write takes the `*`
 * lease and serializes. Leases are committed rows rather than long SQLite
 * transactions, so a Worker waiting on a conflicting path does not block
 * unrelated scope acquisition.
 *
 * 按文件或目录 Scope 划分的跨进程写入租约。
 *
 * 同一工作区中编辑互不重叠文件的两个 Worker 可以并行。任何重叠路径、未声明范围的写入或整工作区
 * 写入使用 `*` 租约并串行。租约是已提交的行而不是长时间 SQLite 事务，因此等待冲突路径的
 * Worker 不会阻塞无关 Scope 的获取。
 */
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { canonicalPath, pathWithin } from "../authority/scope.ts";

const RETRY_MS = 25;
const CASE_INSENSITIVE_PLATFORM = process.platform === "darwin" || process.platform === "win32";

export interface WriteScopeLockOptions {
  signal?: AbortSignal;
}

export interface WriteLeaseRow {
  token: string;
  pid: number;
  resource: string;
  acquired_at: string;
}

function comparablePath(path: string): string {
  return CASE_INSENSITIVE_PLATFORM ? path.toLowerCase() : path;
}

/** Canonicalize and sort lease resources. `*` dominates every path. 规范化并排序租约范围，`*` 优先于一切路径。 */
export function normalizeWriteResources(resources: readonly string[]): string[] {
  if (resources.length === 0 || resources.some((resource) => resource.trim() === "*")) return ["*"];
  const normalized = new Set<string>();
  for (const resource of resources) {
    const trimmed = resource.trim();
    if (trimmed.length === 0) continue;
    normalized.add(comparablePath(canonicalPath(resolve(trimmed))));
  }
  return normalized.size === 0 ? ["*"] : [...normalized].sort();
}

/** Whether two normalized resources cover any common path. 两个规范化范围是否覆盖任何共同路径。 */
export function writeResourcesConflict(left: string, right: string): boolean {
  if (left === "*" || right === "*") return true;
  return left === right || pathWithin(left, right) || pathWithin(right, left);
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return (error as NodeJS.ErrnoException | undefined)?.code !== "ESRCH";
  }
}

function isBusy(error: unknown): boolean {
  const record = error as { errcode?: number; code?: string; message?: string } | undefined;
  return record?.errcode === 5
    || record?.code === "SQLITE_BUSY"
    || /database is locked|SQLITE_BUSY/i.test(record?.message ?? "");
}

function waitForRetry(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted === true) return Promise.reject(signal.reason ?? new Error("Write lease wait was cancelled."));
  return new Promise((resolveWait, rejectWait) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolveWait();
    }, RETRY_MS);
    const onAbort = (): void => {
      clearTimeout(timer);
      rejectWait(signal?.reason ?? new Error("Write lease wait was cancelled."));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function ensureSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS write_leases (
      token TEXT NOT NULL,
      pid INTEGER NOT NULL,
      resource TEXT NOT NULL,
      acquired_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_write_leases_resource ON write_leases(resource);
  `);
}

async function releaseLease(lockFile: string, token: string): Promise<void> {
  const db = new DatabaseSync(lockFile);
  db.exec("PRAGMA busy_timeout=0");
  try {
    for (;;) {
      let began = false;
      try {
        ensureSchema(db);
        db.exec("BEGIN IMMEDIATE");
        began = true;
        db.prepare("DELETE FROM write_leases WHERE token = ?").run(token);
        db.exec("COMMIT");
        return;
      } catch (error: unknown) {
        if (began) {
          try {
            db.exec("ROLLBACK");
          } catch {
            // The transaction may already be rolled back. 事务可能已经回滚。
          }
        }
        if (!isBusy(error)) throw error;
        await new Promise((resolveWait) => setTimeout(resolveWait, RETRY_MS));
      }
    }
  } finally {
    db.close();
  }
}

export class WriteScopeLock {
  /**
   * Acquire all requested scope leases atomically, or wait until conflicts
   * clear. The returned release function deletes this acquisition's rows.
   * 原子取得全部请求的范围租约，有冲突时等待。返回的释放函数删除本次获取的行。
   */
  async acquire(
    lockFile: string,
    resources: readonly string[],
    options: WriteScopeLockOptions = {},
  ): Promise<() => Promise<void>> {
    const lockPath = resolve(lockFile);
    const normalized = normalizeWriteResources(resources);
    const token = randomUUID();
    const pid = process.pid;
    const signal = options.signal;
    await mkdir(dirname(lockPath), { recursive: true });
    const db = new DatabaseSync(lockPath);
    db.exec("PRAGMA busy_timeout=0");
    try {
      for (;;) {
        if (signal?.aborted === true) throw signal.reason ?? new Error("Write lease wait was cancelled.");
        let began = false;
        try {
          ensureSchema(db);
          db.exec("BEGIN IMMEDIATE");
          began = true;
          const rows = db.prepare("SELECT token, pid, resource, acquired_at FROM write_leases").all() as unknown as WriteLeaseRow[];
          const active: WriteLeaseRow[] = [];
          const removeStale = db.prepare("DELETE FROM write_leases WHERE token = ?");
          for (const row of rows) {
            if (isProcessAlive(Number(row.pid))) active.push(row);
            else removeStale.run(row.token);
          }
          const conflict = active.some((row) => (
            normalized.some((requested) => writeResourcesConflict(comparablePath(row.resource), requested))
          ));
          if (conflict) {
            db.exec("ROLLBACK");
            began = false;
          } else {
            const acquiredAt = new Date().toISOString();
            const insert = db.prepare("INSERT INTO write_leases (token, pid, resource, acquired_at) VALUES (?, ?, ?, ?)");
            for (const resource of normalized) insert.run(token, pid, resource, acquiredAt);
            db.exec("COMMIT");
            let released = false;
            return async () => {
              if (released) return;
              released = true;
              await releaseLease(lockPath, token);
            };
          }
        } catch (error: unknown) {
          if (began) {
            try {
              db.exec("ROLLBACK");
            } catch {
              // The transaction may already be rolled back. 事务可能已经回滚。
            }
          }
          if (!isBusy(error)) throw error;
        }
        await waitForRetry(signal);
      }
    } finally {
      db.close();
    }
  }
}

/** One lock over all clone-home runtimes, with cross-process coordination in SQLite. 所有 clone-home Runtime 共用一把锁，并通过 SQLite 跨进程协调。 */
export const writeScopeLock = new WriteScopeLock();

/** Derive the lease database next to the runtime's workspace lock file. 在运行时工作区锁文件旁派生租约数据库。 */
export function writeScopeLockFile(workspaceLockFile: string | undefined, workspace: string | undefined): string | undefined {
  if (workspaceLockFile !== undefined) return resolve(dirname(workspaceLockFile), "write-scopes.sqlite3");
  // A Runtime assembled without a clone-home lock still needs a machine-local
  // lease file, never a `.clone` directory inside the owner's project.
  // 没有 clone-home 锁的 Runtime 仍需要本机租约文件，且绝不能在所有者项目里创建 `.clone`。
  if (workspace !== undefined) return resolve(tmpdir(), "clone-ai-write-scopes.sqlite3");
  return undefined;
}

import { createHash, randomUUID } from "node:crypto";
import { constants, existsSync, mkdirSync } from "node:fs";
import { access, chmod, link, lstat, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { canonicalPath, isForbiddenPath, pathWithin } from "../authority/scope.ts";
import { isSensitivePath } from "../main-agent/workspace-ledger.ts";
import type { FileContents } from "./file-delta.ts";

const MAX_VERSION_BYTES = 32 * 1024 * 1024;

export interface FileWriteContext {
  dataDirectory: string;
  runId: string;
  stepId: string;
  workOrderId?: string;
  toolCallId: string;
}

export interface FileRecord {
  id: number;
  runId: string;
  stepId: string;
  workOrderId: string | null;
  toolCallId: string;
  path: string;
  displayPath: string;
  action: "write" | "undo" | "redo";
  status: "pending" | "done" | "aborted" | "untracked";
  beforeHash: string | null;
  afterHash: string | null;
  mode: number;
  createdAt: string;
  reason?: string | null;
}

export interface FileVersion {
  contents: FileContents;
  mode: number;
}

export class ChangeConflict extends Error {}

export function versionHash(data: FileContents): string | null {
  return data === null ? null : createHash("sha256").update(data).digest("hex");
}

function storePath(dataDirectory: string): string {
  return join(dataDirectory, "file-history", "changes.sqlite3");
}

function checkPath(dataDirectory: string, path: string): void {
  const home = canonicalPath(dataDirectory);
  if (canonicalPath(path) !== path || isForbiddenPath(path) || isSensitivePath(path)
    || path.split(sep).some(part => part === ".git" || part === ".rsi")
    || (pathWithin(home, path) && !pathWithin(join(home, "isolated-workspaces"), path))) {
    throw new ChangeConflict("文件路径已变化或属于受保护位置。");
  }
}

export async function diskVersion(dataDirectory: string, path: string): Promise<FileVersion> {
  checkPath(dataDirectory, path);
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!info) return { contents: null, mode: 0o666 & ~process.umask() };
  if (!info.isFile()) throw new ChangeConflict("目标不是普通文件，不支持内容快照。");
  if (info.size > MAX_VERSION_BYTES) throw new ChangeConflict("文件超过 32 MiB，不支持内容快照。");
  return { contents: await readFile(path), mode: info.mode & 0o777 };
}

async function replaceFile(dataDirectory: string, path: string, before: FileVersion, next: FileContents, mode: number, signal?: AbortSignal) {
  const temporary = join(dirname(path), ".clone-write-" + randomUUID());
  let staged = false;
  try {
    if (before.contents !== null) await access(path, constants.W_OK);
    if (next !== null) {
      await writeFile(temporary, next, { flag: "wx", mode: 0o600, flush: true });
      staged = true;
      await chmod(temporary, mode);
    }
    const disk = await diskVersion(dataDirectory, path);
    if (versionHash(disk.contents) !== versionHash(before.contents) || disk.mode !== before.mode) {
      throw new ChangeConflict("文件正在被其他操作修改，请刷新后重试。");
    }
    signal?.throwIfAborted();
    if (next === null) await unlink(path);
    else if (before.contents === null) await link(temporary, path);
    else {
      await rename(temporary, path);
      staged = false;
    }
  } finally {
    if (staged) await unlink(temporary).catch(() => undefined);
  }
}

export class FileHistory {
  readonly #db: DatabaseSync;
  readonly dataDirectory: string;

  static exists(dataDirectory: string): boolean {
    return existsSync(storePath(dataDirectory));
  }

  constructor(dataDirectory: string, readOnly = false) {
    this.dataDirectory = dataDirectory;
    const path = storePath(dataDirectory);
    if (!readOnly) mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.#db = new DatabaseSync(path, { readOnly, timeout: 5000 });
    if (!readOnly) this.#db.exec(
      "CREATE TABLE IF NOT EXISTS versions (hash TEXT PRIMARY KEY, bytes BLOB NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS changes (id INTEGER PRIMARY KEY, runId TEXT NOT NULL, stepId TEXT NOT NULL," +
      " workOrderId TEXT, toolCallId TEXT NOT NULL, path TEXT NOT NULL, displayPath TEXT NOT NULL," +
      " action TEXT NOT NULL, status TEXT NOT NULL, beforeHash TEXT, afterHash TEXT, mode INTEGER, createdAt TEXT, reason TEXT);" +
      "CREATE INDEX IF NOT EXISTS by_run ON changes(runId, id);"
    );
    const columns = this.#db.prepare("PRAGMA table_info(changes)").all() as Array<{ name?: string }>;
    if (!columns.some(column => column.name === "reason")) {
      this.#db.exec("ALTER TABLE changes ADD COLUMN reason TEXT");
    }
    this.#db.exec("CREATE UNIQUE INDEX IF NOT EXISTS writing ON changes(path) WHERE status = 'pending';");
  }

  close(): void {
    this.#db.close();
  }

  dbInsertUntracked(record: Omit<FileRecord, "id" | "action"> & { action: "write"; reason: string }): void {
    this.#db.prepare(
      "INSERT INTO changes(runId, stepId, workOrderId, toolCallId, path, displayPath, action, status, beforeHash, afterHash, mode, createdAt, reason)" +
      " VALUES (?, ?, ?, ?, ?, ?, 'write', 'untracked', NULL, NULL, ?, ?, ?)",
    ).run(record.runId, record.stepId, record.workOrderId, record.toolCallId, record.path, record.displayPath, record.mode, record.createdAt, record.reason);
  }

  records(runId: string): FileRecord[] {
    return this.#db.prepare("SELECT * FROM changes WHERE runId = ? ORDER BY id").all(runId) as unknown as FileRecord[];
  }

  contents(hash: string | null): FileContents {
    if (hash === null) return null;
    const bytes = this.#db.prepare("SELECT bytes FROM versions WHERE hash = ?").get(hash)?.bytes;
    if (!(bytes instanceof Uint8Array) || versionHash(Buffer.from(bytes)) !== hash) {
      throw new ChangeConflict("历史版本缺失或校验失败，请保留当前文件。");
    }
    return Buffer.from(bytes);
  }

  async reconcile(record: FileRecord): Promise<void> {
    if (record.status !== "pending") return;
    const observed = versionHash((await diskVersion(this.dataDirectory, record.path)).contents);
    if (observed !== record.afterHash && observed !== record.beforeHash) {
      throw new ChangeConflict(record.displayPath + " 在中断后有其他修改，需要手动核对。");
    }
    this.#settle(record.id, observed === record.afterHash ? "done" : "aborted");
  }

  #settle(id: number, status: "done" | "aborted"): void {
    this.#db.prepare("UPDATE changes SET status = ? WHERE id = ? AND status = 'pending'").run(status, id);
  }

  async apply(
    source: Pick<FileRecord, "runId" | "stepId" | "toolCallId" | "path" | "displayPath" | "workOrderId" | "mode">,
    action: FileRecord["action"], before: FileVersion, after: FileContents, signal?: AbortSignal,
  ): Promise<void> {
    if (after && after.length > MAX_VERSION_BYTES) throw new ChangeConflict("单个版本超过 16 MiB，已停止写入。");
    const beforeHash = versionHash(before.contents);
    const afterHash = versionHash(after);
    if (beforeHash === afterHash) return;
    const mode = before.mode || source.mode || 0o666;
    let id: number;
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const store = this.#db.prepare("INSERT OR IGNORE INTO versions(hash, bytes) VALUES (?, ?)");
      if (before.contents !== null) store.run(beforeHash, before.contents);
      if (after !== null) store.run(afterHash, after);
      const insert = this.#db.prepare(
        "INSERT INTO changes(runId, stepId, workOrderId, toolCallId, path, displayPath, action, status, beforeHash, afterHash, mode, createdAt)" +
        " VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)",
      );
      id = Number(insert.run(source.runId, source.stepId, source.workOrderId, source.toolCallId, source.path,
        source.displayPath, action, beforeHash, afterHash, mode, new Date().toISOString()).lastInsertRowid);
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
    try {
      await replaceFile(this.dataDirectory, source.path, before, after, mode, signal);
    } catch (error) {
      this.#settle(id, "aborted");
      throw error;
    }
    this.#settle(id, "done");
  }
}

export async function writeTrackedFile(
  context: { history?: FileWriteContext; workspace: string; signal?: AbortSignal },
  path: string, previous: string | undefined, next: string,
): Promise<void> {
  context.signal?.throwIfAborted();
  if (!context.history) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, next, "utf8");
    return;
  }
  const owner = context.history;
  const target = canonicalPath(path);
  const root = canonicalPath(context.workspace);
  const displayPath = pathWithin(root, target) ? relative(root, target) : target;
  let before: FileVersion;
  try {
    before = await diskVersion(owner.dataDirectory, target);
  } catch (error) {
    const history = new FileHistory(owner.dataDirectory);
    try {
      history.dbInsertUntracked({
        runId: owner.runId, stepId: owner.stepId, workOrderId: owner.workOrderId ?? null,
        toolCallId: owner.toolCallId, path: target, displayPath, action: "write", status: "untracked",
        beforeHash: null, afterHash: null, mode: 0o666, createdAt: new Date().toISOString(),
        reason: error instanceof ChangeConflict ? error.message : "无法读取修改前内容",
      });
    } finally {
      history.close();
    }
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, next, "utf8");
    return;
  }
  if (before.contents?.toString("utf8") !== previous) throw new ChangeConflict("读取后文件已变化，请重新读取。");
  const history = new FileHistory(owner.dataDirectory);
  try {
    await mkdir(dirname(target), { recursive: true });
    await history.apply({ ...owner, path: target, displayPath, workOrderId: owner.workOrderId ?? null, mode: before.mode },
      "write", before, Buffer.from(next), context.signal);
  } finally {
    history.close();
  }
}

#!/usr/bin/env node
/**
 * Read-only EvalTrajectory v1 JSONL exporter.
 *
 * Reads the SQLite journal with a read-only connection, projects trajectories
 * through `projectEvalTrajectories`, applies the repository's existing PII,
 * home-path and secret-like-value hygiene, and writes JSONL to stdout or an
 * explicitly named file. It never creates or migrates a journal and never
 * prints payload contents in errors.
 *
 * 只读 EvalTrajectory v1 JSONL 导出器。
 *
 * 用只读连接读取 SQLite Journal，经 `projectEvalTrajectories` 投影后，复用仓库现有
 * PII、家目录与凭据样值卫生规则，把 JSONL 写到 stdout 或指定文件。它绝不创建或迁移
 * Journal，也不在错误里打印原始载荷内容。
 */
import { existsSync } from "node:fs";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import { resolveClonePaths } from "../config/clone-home.ts";
import type { JournalEvent, JournalEventType } from "../core/contracts.ts";
import { redactMemoryPii } from "../memory/memory-hygiene.ts";
import { defaultHomes, findSecretLike, replaceHomeDirectories, SECRET_PATTERNS } from "./cassette.ts";
import { projectEvalTrajectories, type EvalTrajectoryV1 } from "./trajectory.ts";

function asOutputRecord(row: unknown): Record<string, unknown> {
  return typeof row === "object" && row !== null ? row as Record<string, unknown> : {};
}

/**
 * Open the journal read-only and materialize its events in sequence order.
 * 以只读方式打开 Journal，并按 sequence 顺序物化事件。
 */
export function readJournalEventsReadOnly(sqlitePath: string): JournalEvent[] {
  if (!existsSync(sqlitePath)) {
    throw new Error("Journal SQLite file not found.");
  }
  let db: DatabaseSync;
  try {
    // A cleanly closed WAL database still remembers WAL mode in its header.
    // Opening it read-only would otherwise create empty -wal/-shm sidecars;
    // immutable avoids that when no live WAL files exist. If WAL files do
    // exist, regular read-only mode is required so committed WAL frames are
    // visible and no sidecar is fabricated where one was absent.
    // 干净关闭的 WAL 数据库头仍记住 WAL 模式；此时普通只读打开会凭空创建空的
    // -wal/-shm 边车文件，所以没有现存 WAL 边车时用 immutable 避免创建；若边车存在，
    // 则必须用普通只读模式才能看到 WAL 中已提交的记录且不会伪造缺失边车。
    const hasLiveSidecars = existsSync(`${sqlitePath}-wal`) || existsSync(`${sqlitePath}-shm`);
    const databaseTarget = hasLiveSidecars
      ? sqlitePath
      : `${pathToFileURL(sqlitePath).href}?mode=ro&immutable=1`;
    db = new DatabaseSync(databaseTarget, { readOnly: true, timeout: 5_000 });
  } catch {
    throw new Error("Unable to open the journal SQLite database read-only.");
  }
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("PRAGMA query_only = ON");
    const rows = db.prepare(
      "SELECT sequence, id, type, occurred_at AS occurredAt, task_id AS taskId, run_id AS runId, payload "
      + "FROM journal_events ORDER BY sequence ASC",
    ).all();
    const events: JournalEvent[] = [];
    for (const raw of rows) {
      const row = asOutputRecord(raw);
      const sequence = typeof row.sequence === "number"
        ? row.sequence
        : typeof row.sequence === "bigint"
          ? Number(row.sequence)
          : Number.NaN;
      if (!Number.isSafeInteger(sequence)
        || typeof row.id !== "string"
        || typeof row.type !== "string"
        || typeof row.occurredAt !== "string"
        || typeof row.payload !== "string") {
        throw new Error(`Malformed journal row at sequence ${Number.isFinite(sequence) ? sequence : "unknown"}.`);
      }
      let payload: unknown;
      try {
        payload = JSON.parse(row.payload) as unknown;
      } catch {
        throw new Error(`Malformed journal payload at sequence ${sequence}.`);
      }
      events.push({
        id: row.id,
        sequence,
        type: row.type as JournalEventType,
        occurredAt: row.occurredAt,
        ...(typeof row.taskId === "string" ? { taskId: row.taskId } : {}),
        ...(typeof row.runId === "string" ? { runId: row.runId } : {}),
        payload,
      });
    }
    return events;
  } finally {
    db.close();
  }
}

function globalPattern(pattern: RegExp): RegExp {
  return new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
}

function redactString(text: string, homes: readonly string[]): string {
  let next = redactMemoryPii(text).text;
  for (const { pattern } of SECRET_PATTERNS) {
    next = next.replace(globalPattern(pattern), "[redacted]");
  }
  next = replaceHomeDirectories(next, homes);
  return next;
}

function redactValue(value: unknown, path: string, homes: readonly string[]): unknown {
  if (typeof value === "string") {
    const sanitized = redactString(value, homes);
    const found = findSecretLike(sanitized, path);
    if (found !== undefined) {
      // Fail closed without echoing the value. 失败关闭，且不回显原值。
      throw new Error(`Secret-like value refused in trajectory field ${found.field || path} (${found.name}).`);
    }
    return sanitized;
  }
  if (Array.isArray(value)) {
    return value.map((item, index) => redactValue(item, `${path}[${index}]`, homes));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (item === undefined) continue;
      out[key] = redactValue(item, `${path}.${key}`, homes);
    }
    return out;
  }
  return value;
}

/**
 * Apply existing redaction and privacy rules to a projected trajectory tree.
 * 对投影出的轨迹树复用现有脱敏与隐私规则。
 */
export function redactEvalTrajectory<T>(value: T, extraHomes: readonly string[] = []): T {
  const homes = [...defaultHomes(), ...extraHomes].filter((home, index, all) => (
    home.length > 1 && all.indexOf(home) === index
  ));
  return redactValue(value, "$", homes) as T;
}

/**
 * One JSON object per line, with a trailing newline for non-empty output.
 * 每行一个 JSON 对象；非空输出以换行结尾。
 */
export function evalTrajectoriesToJsonl(trajectories: readonly EvalTrajectoryV1[]): string {
  return trajectories.map((trajectory) => JSON.stringify(trajectory)).join("\n")
    + (trajectories.length === 0 ? "" : "\n");
}

export interface ExportEvalTrajectoriesOptions {
  /** Clone home (data directory) or a direct SQLite/legacy-compatible home. Clone 主目录（数据目录）。 */
  home?: string;
  /** Output file path; omit to write JSONL to stdout. 输出文件；省略则写 stdout。 */
  out?: string;
  /** Destination used when `out` is omitted; `false` suppresses writing. 未指定 `out` 时的目标；false 表示不写。 */
  stdout?: { write(chunk: string): unknown } | false;
}

export interface ExportEvalTrajectoriesResult {
  count: number;
  jsonl: string;
  home: string;
  sqlitePath: string;
}

/**
 * Export trajectories from a Clone home's SQLite journal without mutation.
 * 从 Clone 主目录的 SQLite Journal 只读导出轨迹，不修改任何文件。
 */
export async function exportEvalTrajectories(
  options: ExportEvalTrajectoriesOptions = {},
): Promise<ExportEvalTrajectoriesResult> {
  const home = resolve(options.home ?? resolveClonePaths().dataDirectory);
  const sqlitePath = join(home, "journal.sqlite3");
  const events = readJournalEventsReadOnly(sqlitePath);
  const trajectories = redactEvalTrajectory(projectEvalTrajectories(events), [home]);
  const jsonl = evalTrajectoriesToJsonl(trajectories);
  if (options.out !== undefined) {
    const outPath = resolve(options.out);
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, jsonl, { encoding: "utf8", mode: 0o600 });
    await chmod(outPath, 0o600);
  } else if (options.stdout !== false) {
    (options.stdout ?? process.stdout).write(jsonl);
  }
  return { count: trajectories.length, jsonl, home, sqlitePath };
}

export interface ExportTrajectoryCliArgs {
  home?: string;
  out?: string;
  help: boolean;
}

export function parseExportTrajectoryArgs(args: readonly string[]): ExportTrajectoryCliArgs {
  const parsed: ExportTrajectoryCliArgs = { help: false };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--help" || arg === "-h") {
      parsed.help = true;
      continue;
    }
    if (arg === "--home" || arg === "--out") {
      const value = args[index + 1];
      if (value === undefined || value.length === 0 || value.startsWith("--")) {
        throw new Error(`Missing value for ${arg}.`);
      }
      parsed[arg === "--home" ? "home" : "out"] = value;
      index += 1;
      continue;
    }
    if (arg.startsWith("--home=")) {
      const value = arg.slice("--home=".length);
      if (value.length === 0) throw new Error("Missing value for --home.");
      parsed.home = value;
      continue;
    }
    if (arg.startsWith("--out=")) {
      const value = arg.slice("--out=".length);
      if (value.length === 0) throw new Error("Missing value for --out.");
      parsed.out = value;
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }
  return parsed;
}

export const EXPORT_TRAJECTORIES_USAGE = [
  "Usage: node --experimental-strip-types src/eval/export-trajectories.ts [--home <dir>] [--out <file>]",
  "  --home <dir>   Clone home containing journal.sqlite3 (default: resolved CLONE_HOME)",
  "  --out <file>   Write JSONL to a mode-0600 file; omit to write JSONL to stdout",
].join("\n");

export async function runExportTrajectoryCli(args: readonly string[]): Promise<number> {
  let parsed: ExportTrajectoryCliArgs;
  try {
    parsed = parseExportTrajectoryArgs(args);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Invalid arguments.");
    return 2;
  }
  if (parsed.help) {
    console.log(EXPORT_TRAJECTORIES_USAGE);
    return 0;
  }
  try {
    const result = await exportEvalTrajectories({ home: parsed.home, out: parsed.out });
    if (parsed.out !== undefined) {
      console.log(`Wrote ${result.count} trajectories to ${parsed.out}.`);
    }
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Export failed.");
    return 1;
  }
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(resolve(entry)).href;
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  process.exitCode = await runExportTrajectoryCli(process.argv.slice(2));
}

/**
 * Disk governance for the local clone home.
 *
 * The data directory mixes durable truth (journal, memory, config) with
 * derived products (workspace checkpoints, workspace history, prompt
 * snapshots, failed traces, logs). Derived products used to grow without any
 * bound: full-workspace checkpoint copies accumulated forever after their runs
 * were already terminal. This module accounts for what lives under the data
 * directory and sweeps derived data under one explicit policy, while never
 * deleting the durable ledger or anything referenced by an active run.
 *
 * 本地 clone home 的磁盘治理。
 *
 * 数据目录混合了持久真相（journal、记忆、配置）与派生数据（工作区检查点、工作区历史、
 * 提示词快照、失败轨迹、日志）。派生数据此前没有上限：全量工作区检查点在其 Run 早已终态
 * 之后仍不断累积。本模块统计数据目录占用，并按一份明确策略清扫派生数据，同时永不删除
 * 持久账本或仍被活动 Run 引用的内容。
 */
import { lstat, mkdir, open, readdir, readFile, rm, stat, truncate, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import type { RunStatus } from "../core/contracts.ts";
import { createJournalStore } from "../core/sqlite-journal.ts";
import { replay } from "../core/run-state.ts";
import { pruneWorkspaceLedger } from "../main-agent/workspace-ledger.ts";

export interface StoragePolicy {
  /** Checkpoints younger than this (or within the newest count) are kept. 在此天数内（或在最新数量内）的检查点保留。 */
  checkpointRetentionDays: number;
  /** The newest N checkpoints are always kept regardless of age. 最新的 N 份检查点无论年龄都保留。 */
  checkpointMaxCount: number;
  promptSnapshotMaxFiles: number;
  failedTraceMaxFiles: number;
  companionLogMaxBytes: number;
}

export const DEFAULT_STORAGE_POLICY: StoragePolicy = {
  checkpointRetentionDays: 7,
  checkpointMaxCount: 20,
  promptSnapshotMaxFiles: 200,
  failedTraceMaxFiles: 100,
  companionLogMaxBytes: 5 * 1024 * 1024,
};

export const STORAGE_SWEEP_FILE = "storage-governance.json";
export const DEFAULT_STORAGE_SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000;

const TERMINAL_RUN_STATUSES: ReadonlySet<RunStatus> = new Set(["completed", "failed", "cancelled"]);
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_REPORTED_REMOVALS = 40;

export type StorageEntryKind = "ledger" | "derived" | "log" | "data" | "legacy" | "other";

export interface StorageEntry {
  name: string;
  kind: StorageEntryKind;
  /** Whether the sweep may reclaim space from this entry. 清扫是否可以回收该条目。 */
  governed: boolean;
  bytes: number;
  files: number;
}

export interface StorageRemoval {
  name: string;
  path: string;
  bytes: number;
  reason: string;
}

export interface StorageSweepResult {
  at: string;
  dryRun: boolean;
  reclaimedBytes: number;
  removed: StorageRemoval[];
  protectedCheckpoints: string[];
  kept: { checkpoints: number; promptSnapshots: number; failedTraces: number };
  companionLog: { rotated: boolean; bytes: number };
  workspaceHistory?: { removedDays: number; removedBlobs: number };
  errors: string[];
}

export interface StorageReport {
  generatedAt: string;
  dataDirectory: string;
  totalBytes: number;
  entries: StorageEntry[];
  policy: StoragePolicy;
  lastSweep?: StorageSweepResult;
}

function positiveInteger(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

/** Resolve the storage policy from defaults, explicit overrides and environment variables. 由默认值、显式覆盖与环境变量解析存储策略。 */
export function resolveStoragePolicy(
  overrides: Partial<StoragePolicy> = {},
  environment: NodeJS.ProcessEnv = process.env,
): StoragePolicy {
  return {
    checkpointRetentionDays: overrides.checkpointRetentionDays
      ?? positiveInteger(environment.CLONE_AI_STORAGE_CHECKPOINT_DAYS, DEFAULT_STORAGE_POLICY.checkpointRetentionDays),
    checkpointMaxCount: overrides.checkpointMaxCount
      ?? positiveInteger(environment.CLONE_AI_STORAGE_CHECKPOINT_KEEP, DEFAULT_STORAGE_POLICY.checkpointMaxCount),
    promptSnapshotMaxFiles: overrides.promptSnapshotMaxFiles
      ?? positiveInteger(environment.CLONE_AI_STORAGE_PROMPT_SNAPSHOTS, DEFAULT_STORAGE_POLICY.promptSnapshotMaxFiles),
    failedTraceMaxFiles: overrides.failedTraceMaxFiles
      ?? positiveInteger(environment.CLONE_AI_STORAGE_FAILED_TRACES, DEFAULT_STORAGE_POLICY.failedTraceMaxFiles),
    companionLogMaxBytes: overrides.companionLogMaxBytes
      ?? positiveInteger(environment.CLONE_AI_STORAGE_LOG_MAX_BYTES, DEFAULT_STORAGE_POLICY.companionLogMaxBytes),
  };
}

function numberFromEnv(environment: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = environment[name];
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 60_000 ? parsed : fallback;
}

/** How often the companion may run an automatic sweep. 侧车自动清扫的最小间隔。 */
export function resolveStorageSweepInterval(environment: NodeJS.ProcessEnv = process.env): number {
  return numberFromEnv(environment, "CLONE_AI_STORAGE_SWEEP_INTERVAL_MS", DEFAULT_STORAGE_SWEEP_INTERVAL_MS);
}

function classify(name: string): { kind: StorageEntryKind; governed: boolean } {
  if (name.startsWith("journal.sqlite3")) return { kind: "ledger", governed: false };
  if (name === "checkpoints") return { kind: "derived", governed: true };
  if (name === "workspace-history") return { kind: "derived", governed: true };
  if (name === "prompt-snapshots") return { kind: "derived", governed: true };
  if (name === "failed-traces") return { kind: "derived", governed: true };
  if (name === "companion.log") return { kind: "log", governed: true };
  if (name.startsWith("branch-backups") || name.startsWith("journal-backup")) return { kind: "legacy", governed: false };
  if (name.endsWith(".jsonl") || name.endsWith(".log")) return { kind: "log", governed: false };
  if (name === "memory" || name === "outcomes" || name === "audit") return { kind: "data", governed: false };
  return { kind: "other", governed: false };
}

async function measurePath(path: string): Promise<{ bytes: number; files: number }> {
  const info = await lstat(path).catch(() => undefined);
  if (info === undefined || info.isSymbolicLink()) return { bytes: 0, files: 0 };
  if (info.isFile()) return { bytes: info.size, files: 1 };
  if (!info.isDirectory()) return { bytes: 0, files: 0 };
  let bytes = 0;
  let files = 0;
  const stack = [path];
  while (stack.length > 0) {
    const current = stack.pop()!;
    const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const child = join(current, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) stack.push(child);
      else if (entry.isFile()) {
        const childInfo = await lstat(child).catch(() => undefined);
        if (childInfo !== undefined) {
          bytes += childInfo.size;
          files += 1;
        }
      }
    }
  }
  return { bytes, files };
}

async function readLastSweep(dataDirectory: string): Promise<StorageSweepResult | undefined> {
  try {
    const parsed = JSON.parse(await readFile(join(dataDirectory, STORAGE_SWEEP_FILE), "utf8")) as { lastResult?: StorageSweepResult };
    return parsed.lastResult;
  } catch {
    return undefined;
  }
}

/** Read-only accounting of the data directory and the active policy. 数据目录与当前策略的只读统计。 */
export async function inspectStorage(
  dataDirectory: string,
  options: { policy?: Partial<StoragePolicy>; environment?: NodeJS.ProcessEnv } = {},
): Promise<StorageReport> {
  const root = resolve(dataDirectory);
  const policy = resolveStoragePolicy(options.policy, options.environment);
  const entries: StorageEntry[] = [];
  const children = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const child of children) {
    if (child.isSymbolicLink()) continue;
    const measured = await measurePath(join(root, child.name));
    const { kind, governed } = classify(child.name);
    entries.push({ name: child.name, kind, governed, bytes: measured.bytes, files: measured.files });
  }
  entries.sort((left, right) => right.bytes - left.bytes || left.name.localeCompare(right.name));
  const totalBytes = entries.reduce((sum, entry) => sum + entry.bytes, 0);
  const lastSweep = await readLastSweep(root);
  return {
    generatedAt: new Date().toISOString(),
    dataDirectory: root,
    totalBytes,
    entries,
    policy,
    ...(lastSweep === undefined ? {} : { lastSweep }),
  };
}

interface CheckpointInfo {
  locator: string;
  jsonPath?: string;
  filesPath?: string;
  bytes: number;
  mtimeMs: number;
}

async function scanCheckpoints(directory: string): Promise<CheckpointInfo[]> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  const checkpoints = new Map<string, CheckpointInfo>();
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const path = join(directory, entry.name);
    if (entry.isFile() && entry.name.endsWith(".json")) {
      const locator = entry.name.slice(0, -".json".length);
      const info = await lstat(path).catch(() => undefined);
      const existing = checkpoints.get(locator) ?? { locator, bytes: 0, mtimeMs: 0 };
      existing.jsonPath = path;
      existing.bytes += info?.size ?? 0;
      existing.mtimeMs = Math.max(existing.mtimeMs, info?.mtimeMs ?? 0);
      checkpoints.set(locator, existing);
    } else if (entry.isDirectory() && entry.name.endsWith(".files")) {
      const locator = entry.name.slice(0, -".files".length);
      const measured = await measurePath(path);
      const info = await lstat(path).catch(() => undefined);
      const existing = checkpoints.get(locator) ?? { locator, bytes: 0, mtimeMs: 0 };
      existing.filesPath = path;
      existing.bytes += measured.bytes;
      existing.mtimeMs = Math.max(existing.mtimeMs, info?.mtimeMs ?? 0);
      checkpoints.set(locator, existing);
    }
  }
  return [...checkpoints.values()].sort((left, right) => right.mtimeMs - left.mtimeMs || left.locator.localeCompare(right.locator));
}

/**
 * Checkpoint locators that a non-terminal run still points at. If the journal
 * cannot be read the caller must skip checkpoint pruning rather than guess.
 * 仍被非终态 Run 引用的 checkpoint locator。若 journal 不可读，调用方必须跳过 checkpoint
 * 清理，而不是猜测。
 */
export async function activeCheckpointLocators(dataDirectory: string): Promise<{ locators: Set<string> } | { error: string }> {
  const journal = createJournalStore(dataDirectory);
  try {
    const state = replay(await journal.list());
    const locators = new Set<string>();
    for (const subagent of Object.values(state.subagents)) {
      if (subagent.workspaceCheckpoint === undefined) continue;
      const run = state.runs[subagent.runId];
      if (run === undefined || !TERMINAL_RUN_STATUSES.has(run.status)) locators.add(subagent.workspaceCheckpoint);
    }
    return { locators };
  } catch (error: unknown) {
    return { error: error instanceof Error ? error.message : String(error) };
  } finally {
    (journal as { close?: () => void }).close?.();
  }
}

async function capDirectoryEntries(
  directory: string,
  maxEntries: number,
  reason: string,
  dryRun: boolean,
  removed: StorageRemoval[],
  errors: string[],
): Promise<number> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  const items: Array<{ name: string; path: string; bytes: number; mtimeMs: number; directory: boolean }> = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const path = join(directory, entry.name);
    const info = await lstat(path).catch(() => undefined);
    if (info === undefined) continue;
    const measured = entry.isDirectory() ? await measurePath(path) : { bytes: info.size };
    items.push({ name: entry.name, path, bytes: measured.bytes, mtimeMs: info.mtimeMs, directory: entry.isDirectory() });
  }
  items.sort((left, right) => right.mtimeMs - left.mtimeMs || left.name.localeCompare(right.name));
  const kept = items.slice(0, maxEntries);
  for (const item of items.slice(maxEntries)) {
    removed.push({ name: `${directory.split("/").pop()}/${item.name}`, path: item.path, bytes: item.bytes, reason });
    if (dryRun) continue;
    try {
      await rm(item.path, { recursive: item.directory, force: true });
    } catch (error: unknown) {
      errors.push(`${item.path}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return kept.length;
}

async function rotateCompanionLog(
  path: string,
  maxBytes: number,
  dryRun: boolean,
  errors: string[],
): Promise<{ rotated: boolean; bytes: number }> {
  const info = await stat(path).catch(() => undefined);
  if (info === undefined || !info.isFile() || info.size <= maxBytes) return { rotated: false, bytes: 0 };
  const keepBytes = Math.max(1, Math.floor(maxBytes / 2));
  const tailStart = Math.max(0, info.size - keepBytes);
  if (dryRun) return { rotated: true, bytes: 0 };
  try {
    const handle = await open(path, "r");
    let tail: Buffer;
    try {
      tail = Buffer.alloc(info.size - tailStart);
      await handle.read(tail, 0, tail.length, tailStart);
    } finally {
      await handle.close();
    }
    await writeFile(`${path}.1`, tail);
    // Truncate in place: launchd holds an O_APPEND descriptor on this file, so
    // renaming would leave the writer on the old inode instead of the new log.
    // 原地截断：launchd 持有该文件的 O_APPEND 描述符，重命名会让写入继续落在旧 inode 上。
    await truncate(path, 0);
    return { rotated: true, bytes: 0 };
  } catch (error: unknown) {
    errors.push(`${path}: ${error instanceof Error ? error.message : String(error)}`);
    return { rotated: false, bytes: 0 };
  }
}

/**
 * Sweep derived data under the policy and persist the result. Dry-run reports
 * what would be reclaimed without touching the filesystem.
 * 按策略清扫派生数据并持久化结果。dry-run 只报告可回收内容，不触碰文件系统。
 */
export async function governStorage(
  dataDirectory: string,
  options: {
    policy?: Partial<StoragePolicy>;
    environment?: NodeJS.ProcessEnv;
    now?: Date;
    dryRun?: boolean;
    pruneWorkspaceHistory?: boolean;
  } = {},
): Promise<StorageSweepResult> {
  const root = resolve(dataDirectory);
  const policy = resolveStoragePolicy(options.policy, options.environment);
  const now = options.now ?? new Date();
  const dryRun = options.dryRun === true;
  const removed: StorageRemoval[] = [];
  const errors: string[] = [];
  const protectedLocators: string[] = [];

  // Checkpoints. A checkpoint is derived evidence; once its run is terminal
  // and the retention window passed, it no longer arbitrates anything.
  // 检查点。检查点是派生证据；Run 终态且超过保留窗口后，它不再用于任何裁决。
  let keptCheckpoints = 0;
  const checkpointDirectory = join(root, "checkpoints");
  const active = await activeCheckpointLocators(root);
  if ("error" in active) {
    errors.push(`checkpoints: journal unreadable, skipping pruning (${active.error})`);
    keptCheckpoints = (await scanCheckpoints(checkpointDirectory)).length;
  } else {
    const cutoffMs = now.getTime() - policy.checkpointRetentionDays * DAY_MS;
    const checkpoints = await scanCheckpoints(checkpointDirectory);
    for (const [index, checkpoint] of checkpoints.entries()) {
      const protectedByRun = active.locators.has(checkpoint.locator);
      // Keep a checkpoint only when it is both young enough and within the
      // newest count (or a non-terminal run still references it). Age and count
      // are separate bounds; either one alone must be able to reclaim space.
      // 检查点只有在既足够新、又位于最新数量内（或被非终态 Run 引用）时才保留。
      // 年龄与数量是两个独立上限，任何一个都应能回收空间。
      const keep = protectedByRun || (index < policy.checkpointMaxCount && checkpoint.mtimeMs >= cutoffMs);
      if (protectedByRun) protectedLocators.push(checkpoint.locator);
      if (keep) {
        keptCheckpoints += 1;
        continue;
      }
      const reason = index >= policy.checkpointMaxCount
        ? `older than the newest ${policy.checkpointMaxCount} checkpoints`
        : `unreferenced checkpoint older than ${policy.checkpointRetentionDays} days`;
      removed.push({ name: `checkpoints/${checkpoint.locator}`, path: checkpoint.jsonPath ?? checkpoint.filesPath ?? checkpointDirectory, bytes: checkpoint.bytes, reason });
      if (dryRun) continue;
      try {
        if (checkpoint.jsonPath !== undefined) await rm(checkpoint.jsonPath, { force: true });
        if (checkpoint.filesPath !== undefined) await rm(checkpoint.filesPath, { recursive: true, force: true });
      } catch (error: unknown) {
        errors.push(`checkpoint ${checkpoint.locator}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  const promptSnapshots = await capDirectoryEntries(
    join(root, "prompt-snapshots"), policy.promptSnapshotMaxFiles, `beyond the newest ${policy.promptSnapshotMaxFiles} prompt snapshots`, dryRun, removed, errors,
  );
  const failedTraces = await capDirectoryEntries(
    join(root, "failed-traces"), policy.failedTraceMaxFiles, `beyond the newest ${policy.failedTraceMaxFiles} failed traces`, dryRun, removed, errors,
  );
  const companionLog = await rotateCompanionLog(join(root, "companion.log"), policy.companionLogMaxBytes, dryRun, errors);

  let workspaceHistory: { removedDays: number; removedBlobs: number } | undefined;
  if (options.pruneWorkspaceHistory === true) {
    try {
      workspaceHistory = await pruneWorkspaceLedger(root, { now });
    } catch (error: unknown) {
      errors.push(`workspace-history: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const at = now.toISOString();
  const result: StorageSweepResult = {
    at,
    dryRun,
    reclaimedBytes: removed.reduce((sum, item) => sum + item.bytes, 0),
    removed,
    protectedCheckpoints: protectedLocators,
    kept: { checkpoints: keptCheckpoints, promptSnapshots, failedTraces },
    companionLog,
    ...(workspaceHistory === undefined ? {} : { workspaceHistory }),
    errors,
  };
  if (!dryRun) {
    await mkdir(root, { recursive: true });
    const recorded: StorageSweepResult = { ...result, removed: removed.slice(0, MAX_REPORTED_REMOVALS) };
    await writeFile(
      join(root, STORAGE_SWEEP_FILE),
      `${JSON.stringify({ version: 1, lastSweepAt: at, policy, lastResult: recorded }, null, 2)}\n`,
      "utf8",
    ).catch(() => undefined);
  }
  return result;
}

import { resolveClonePaths } from "../config/clone-home.ts";
import type { JournalEvent, Run } from "../core/contracts.ts";
import type { JournalStore } from "../core/journal.ts";
import { labelRun } from "../audit/audit-service.ts";
import { fileDelta, fileDeltaStats, inverseContents, type FileContents, type FileDeltaStats } from "../core/file-delta.ts";
import { ChangeConflict, diskVersion, FileHistory, type FileRecord, type FileVersion } from "../core/file-history.ts";
import { writeScopeLock, writeScopeLockFile } from "../core/write-scope-lock.ts";

export type ChangeAction = "undo" | "redo" | "recover";

interface FileGroup {
  first: FileRecord;
  last: FileRecord;
  writes: number;
  /** Last content produced by an Agent write; 最近一次由 Agent 写入产生的版本哈希。 */
  targetHash: string | null;
  undone: boolean;
  untrackedReason?: string;
}

function groupChanges(records: FileRecord[]): FileGroup[] {
  const files = new Map<string, FileGroup>();
  for (const record of records) {
    if (record.status === "aborted") continue;
    let file = files.get(record.path);
    if (!file) {
      file = {
        first: record, last: record, writes: 0, targetHash: record.afterHash, undone: false,
      };
      files.set(record.path, file);
    }
    file.last = record;
    if (record.status === "untracked") {
      file.untrackedReason = record.reason ?? "该文件未保存可恢复快照";
      continue;
    }
    if (record.status === "pending") continue;
    if (record.action === "write") {
      file.writes++;
      file.targetHash = record.afterHash;
      file.undone = false;
    } else if (record.action === "undo") {
      file.undone = true;
    } else if (record.action === "redo") {
      file.undone = false;
    }
  }
  return [...files.values()].filter(file =>
    file.last.status === "pending" || file.untrackedReason || file.first.beforeHash !== file.targetHash,
  );
}

function stateOf(file: FileGroup): "pending" | "untracked" | "applied" | "undone" {
  if (file.last.status === "pending") return "pending";
  if (file.untrackedReason) return "untracked";
  return file.undone ? "undone" : "applied";
}

function describeFile(history: FileHistory, file: FileGroup, budget: number) {
  const delta = fileDelta(history.contents(file.first.beforeHash), history.contents(file.targetHash));
  if (!delta) return { diff: "", additions: 0, deletions: 0, truncated: true };
  return {
    diff: delta.diff.slice(0, budget),
    additions: delta.additions,
    deletions: delta.deletions,
    truncated: delta.diff.length > budget,
    ...("binary" in delta && delta.binary ? { binary: true } : {}),
  };
}

function applySpan(
  history: FileHistory, baseHash: string | null, targetHash: string | null, action: "undo" | "redo",
  current: FileContents, label: string,
): FileContents {
  if (baseHash === targetHash) return current;
  const base = history.contents(baseHash);
  const target = history.contents(targetHash);
  const merged = action === "undo"
    ? inverseContents(base, target, current)
    : inverseContents(target, base, current);
  if (merged === undefined) throw new ChangeConflict(label + " 与后续修改冲突，请手动核对。");
  return merged;
}

function runState(events: JournalEvent[], runId: string) {
  let status = "";
  let ownerLabel: string | undefined;
  const commands = new Set<string>();
  for (const event of events) {
    if (event.runId !== runId) continue;
    const payload = event.payload as { status?: string; tool?: string; verdict?: string };
    if (event.type === "run.status_changed" || event.type === "run.created") status = payload.status ?? "";
    if (event.type === "audit.labeled" && (payload.verdict === "pass" || payload.verdict === "fail")) ownerLabel = payload.verdict;
    if (event.type === "agent.tool_started" && payload.tool && /run_command|run_check|run_tests|computer-use/.test(payload.tool)) {
      commands.add(payload.tool);
    }
  }
  return { status, ...(ownerLabel ? { ownerLabel } : {}), mutable: ["completed", "failed", "cancelled"].includes(status), commands: [...commands] };
}

export async function rejectRunAndUndo(
  journal: JournalStore, dataDirectory: string, runId: string, note?: string,
): Promise<{ labeled: boolean; undoneFiles: string[]; conflicts: Array<{ path: string; reason: string }> }> {
  // When a run is still waiting_review, labelRun alone leaves it non-mutable and
  // would report success with zero undone files. Refuse clearly so the caller
  // retries once the run has reached a terminal status.
  // 当任务仍处于 `waiting_review` 时，仅打标签会让它保持不可修改状态，若直接返回会误报“已驳回撤销 0 个文件”。
  // 这里明确拒绝并提示稍后重试，直到运行已进入终态后再打标签并撤销。
  const events = await (journal.listForRun?.(runId) ?? journal.list());
  const beforeStatus = runState(events, runId).status;
  if (beforeStatus === "waiting_review") {
    throw new ChangeConflict("这次任务仍处于待复核状态，请先在工作台完成驳回（或将状态推进到终态）后再撤销文件。");
  }
  await labelRun(journal, runId, "fail", note?.trim() || "Owner rejected the delivered result");
  const undoneFiles: string[] = [];
  const conflicts: Array<{ path: string; reason: string }> = [];
  const diff = await recordedRunDiff(dataDirectory, runId, events);
  if (!diff) return { labeled: true, undoneFiles, conflicts };
  if (!diff.mutable) return { labeled: true, undoneFiles, conflicts: diff.files.map(file => ({ path: file.path, reason: "运行尚未结束" })) };
  let revision = diff.revision;
  const targets = diff.files.filter(file => file.state === "applied");
  for (const file of targets) {
    if (file.conflict) {
      conflicts.push({ path: file.path, reason: file.conflict });
      continue;
    }
    try {
      await applyRunChange(dataDirectory, runId, events, "undo", revision, file.id);
      undoneFiles.push(file.path);
      const next = await recordedRunDiff(dataDirectory, runId, events);
      if (next) revision = next.revision;
    } catch (error) {
      conflicts.push({ path: file.path, reason: error instanceof ChangeConflict ? error.message : "撤销失败" });
    }
  }
  return { labeled: true, undoneFiles, conflicts };
}

export async function recordedRunDiff(dataDirectory: string, runId: string, events: JournalEvent[]) {
  if (!FileHistory.exists(dataDirectory)) return undefined;
  const history = new FileHistory(dataDirectory, true);
  try {
    const records = history.records(runId);
    if (!records.length) return undefined;
    const files = [];
    let budget = 200_000;
    for (const file of groupChanges(records)) {
      const state = stateOf(file);
      let conflict: string | undefined = file.untrackedReason;
      if (!conflict && state !== "pending") {
        try {
          const live = await diskVersion(history.dataDirectory, file.first.path);
          applySpan(history, file.first.beforeHash, file.targetHash, file.undone ? "redo" : "undo", live.contents, file.first.displayPath);
        } catch (error) {
          conflict = error instanceof ChangeConflict ? error.message : "文件或版本无法读取，请手动核对。";
        }
      }
      files.push({
        id: file.first.id,
        path: file.first.displayPath,
        writes: file.writes,
        status: file.first.beforeHash === null ? "A" : "M",
        state,
        untracked: false,
        ...(conflict ? { conflict } : {}),
        ...describeFile(history, file, Math.min(40_000, budget)),
      });
      budget = Math.max(0, budget - files.at(-1)!.diff.length);
    }
    return {
      runId, source: "recorded", available: true, revision: records.at(-1)!.id,
      ...runState(events, runId), files, truncated: files.some(file => file.truncated),
    };
  } finally {
    history.close();
  }
}

export interface ChangeCardFile {
  id: number;
  path: string;
  additions: number;
  deletions: number;
  status: "A" | "M";
  state: "applied" | "undone" | "pending" | "untracked";
  binary?: true;
  truncated?: true;
}

export interface ChangeCardTotals {
  additions: number;
  deletions: number;
}

export interface ChangeCard {
  runId: string;
  title: string;
  status: Run["status"];
  revision: number;
  total: number;
  paths: string[];
  pending: boolean;
  undone: number;
  files: ChangeCardFile[];
  totals: ChangeCardTotals;
}

const CARD_STATS_CACHE_LIMIT = 64;
const CARD_STATS_MAX_FILES = 50;
const CARD_STATS_MAX_BYTES = 4 * 1024 * 1024;

interface CardStats {
  files: ChangeCardFile[];
  totals: ChangeCardTotals;
}

// Module-level cache so repeated refreshes of an unchanged run reuse its per-file stats;
// a new record changes the revision and invalidates the entry naturally.
// 模块级缓存：未变化的运行在重复刷新时复用逐文件统计；新增记录会改变 revision，使缓存自然失效。
const cardStatsCache = new Map<string, CardStats>();

function cardStatsKey(dataDirectory: string, runId: string, revision: number): string {
  return `${dataDirectory}:${runId}:${revision}`;
}

function readCachedCardStats(key: string): CardStats | undefined {
  const cached = cardStatsCache.get(key);
  if (!cached) return undefined;
  cardStatsCache.delete(key);
  cardStatsCache.set(key, cached);
  return cached;
}

function writeCachedCardStats(key: string, stats: CardStats): CardStats {
  cardStatsCache.delete(key);
  cardStatsCache.set(key, stats);
  while (cardStatsCache.size > CARD_STATS_CACHE_LIMIT) {
    const oldest = cardStatsCache.keys().next().value;
    if (oldest === undefined) break;
    cardStatsCache.delete(oldest);
  }
  return stats;
}

function buildCardStats(history: FileHistory, files: FileGroup[]): CardStats {
  const entries: ChangeCardFile[] = [];
  let additions = 0;
  let deletions = 0;
  let computed = 0;
  let byteBudget = CARD_STATS_MAX_BYTES;
  for (const file of files) {
    const state = stateOf(file);
    const base = {
      id: file.first.id,
      path: file.first.displayPath,
      status: file.first.beforeHash === null ? "A" as const : "M" as const,
      state,
    };
    if (state === "untracked") {
      entries.push({ ...base, additions: 0, deletions: 0 });
      continue;
    }
    if (computed >= CARD_STATS_MAX_FILES || byteBudget <= 0) {
      entries.push({ ...base, additions: 0, deletions: 0, truncated: true });
      continue;
    }
    computed++;
    let stats: FileDeltaStats;
    try {
      const before = history.contents(file.first.beforeHash);
      const after = history.contents(file.targetHash);
      const bytes = (before?.length ?? 0) + (after?.length ?? 0);
      if (bytes > byteBudget) {
        byteBudget = 0;
        stats = { truncated: true, additions: 0, deletions: 0 };
      } else {
        byteBudget -= bytes;
        stats = fileDeltaStats(before, after);
      }
    } catch {
      // Unreadable snapshots degrade to a truncated row instead of failing the whole card.
      // 快照不可读时降级为截断行，而不是让整张卡片失败。
      stats = { truncated: true, additions: 0, deletions: 0 };
    }
    additions += stats.additions;
    deletions += stats.deletions;
    entries.push({
      ...base,
      additions: stats.additions,
      deletions: stats.deletions,
      ...(stats.binary ? { binary: true as const } : {}),
      ...(stats.truncated ? { truncated: true as const } : {}),
    });
  }
  return { files: entries, totals: { additions, deletions } };
}

export function changeCards(dataDirectory: string, runs: Run[], titleFor: (run: Run) => string): ChangeCard[] | undefined {
  if (!runs.length || !FileHistory.exists(dataDirectory)) return undefined;
  const history = new FileHistory(dataDirectory, true);
  try {
    const cards: ChangeCard[] = [];
    for (const run of runs.toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt)).slice(0, 20)) {
      const records = history.records(run.id);
      const files = groupChanges(records);
      if (!files.length) continue;
      const revision = records.at(-1)!.id;
      const key = cardStatsKey(dataDirectory, run.id, revision);
      const stats = readCachedCardStats(key) ?? writeCachedCardStats(key, buildCardStats(history, files));
      cards.push({
        runId: run.id, title: titleFor(run).slice(0, 90), status: run.status, revision,
        total: files.length, paths: files.slice(0, 3).map(file => file.first.displayPath),
        pending: files.some(file => file.last.status === "pending"),
        undone: files.filter(file => stateOf(file) === "undone").length,
        files: stats.files, totals: stats.totals,
      });
      if (cards.length === 3) break;
    }
    return cards.length ? cards : undefined;
  } finally {
    history.close();
  }
}

export async function applyRunChange(
  dataDirectory: string, runId: string, events: JournalEvent[], action: ChangeAction, revision: number, fileId?: number,
): Promise<void> {
  if (!runState(events, runId).mutable) throw new ChangeConflict("运行结束并完成复核后才能修改文件。");
  if (!FileHistory.exists(dataDirectory)) throw new ChangeConflict("这次运行没有可恢复的版本。");
  const history = new FileHistory(dataDirectory);
  try {
    const records = history.records(runId);
    const selected = groupChanges(records).filter(file => fileId === undefined || file.first.id === fileId);
    if (!selected.length) throw new ChangeConflict("没有匹配的文件版本。");
    const lock = writeScopeLockFile(resolveClonePaths({ dataDirectory }).workspaceLockFile, undefined)!;
    const release = await writeScopeLock.acquire(lock, selected.map(file => file.first.path), { signal: AbortSignal.timeout(4000) });
    try {
      const latest = history.records(runId);
      if (latest.at(-1)?.id !== revision || records.at(-1)?.id !== revision) {
        throw new ChangeConflict("改动记录已更新，请刷新后重试。");
      }
      const files = groupChanges(latest).filter(file => fileId === undefined || file.first.id === fileId);
      const pending = files.filter(file => file.last.status === "pending");
      if (action === "recover") {
        if (!pending.length) throw new ChangeConflict("没有需要核对的中断写入。");
        for (const file of pending) await history.reconcile(file.last);
        return;
      }
      if (pending.length) throw new ChangeConflict("请先核对中断写入。");
      const targets = files.filter(file => stateOf(file) === (action === "undo" ? "applied" : "undone"));
      if (!targets.length) throw new ChangeConflict("文件状态已经更新，请刷新后重试。");

      // Preflight every target before touching disk so a batch never half-applies. // 见上方函数说明，保持行为一致
      const plans: Array<{ source: FileRecord; before: FileVersion; next: FileContents }> = [];
      for (const file of targets) {
        if (file.untrackedReason) throw new ChangeConflict(file.first.displayPath + "：" + file.untrackedReason);
        const disk = await diskVersion(history.dataDirectory, file.first.path);
        const next = applySpan(history, file.first.beforeHash, file.targetHash, action, disk.contents, file.first.displayPath);
        plans.push({ source: file.last, before: disk, next });
      }
      // Undo runs in reverse order of last touch; redo in forward order. // 见上方函数说明，保持行为一致
      plans.sort((left, right) => action === "undo" ? right.source.id - left.source.id : left.source.id - right.source.id);
      for (const plan of plans) await history.apply(plan.source, action, plan.before, plan.next);
    } finally {
      await release();
    }
  } finally {
    history.close();
  }
}

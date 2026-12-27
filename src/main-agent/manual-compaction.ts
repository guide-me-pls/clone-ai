/**
 * Manual conversation compaction: the "压缩会话" action behind the desktop
 * Context popover.
 *
 * Auto-compaction runs inside one model turn and only shrinks that turn's
 * in-memory transcript; the next turn rebuilds history from the turn ledger.
 * A manual compaction therefore needs a persisted checkpoint: older completed
 * turns are summarised deterministically, the newest turns stay verbatim, and
 * `buildHistory` skips everything through the cut and prepends the summary on
 * later turns. Nothing is deleted — the full text remains in the turn ledger
 * and `search_history`.
 *
 * 手动压缩对话：桌面「上下文」弹层里的「压缩会话」动作。
 *
 * 自动压缩只发生在单个模型回合的内存转录里，下一回合仍从回合台账重建历史。因此手动压缩
 * 需要持久化检查点：较早的已完成回合被确定性摘要，最新若干回合保留原文，后续回合的
 * `buildHistory` 跳过切点之前的内容并前置摘要。没有任何内容被删除——全文仍在回合台账与
 * `search_history` 中。
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { AgentMessage } from "../agent/loop.ts";
import { estimateMessages } from "../agent/loop.ts";
import { conversationIdOf } from "./conversation.ts";
import { COMPACTION_PREAMBLE } from "./context-window.ts";
import { readMainAgentTurnRecords } from "./turn-audit.ts";

/** File under the clone home that stores per-conversation compaction checkpoints. 存放按对话压缩检查点的 clone home 文件。 */
export const MANUAL_COMPACTION_FILE = "main-agent-compactions.json";

export interface ManualCompactionCheckpoint {
  conversationId: string;
  at: string;
  /** Last dropped turn; records up to and including it are represented by `summary`. 最后一个被压缩的回合；截至并包含它的回合由 `summary` 代表。 */
  throughTurnId: string;
  throughStartedAt: string;
  droppedTurns: number;
  keptTurns: number;
  summary: string;
  /** Transcript-only token estimates (no tool schemas) before and after. 压缩前后的转录 token 估算（不含工具 Schema）。 */
  estimatedTokensBefore: number;
  estimatedTokensAfter: number;
}

type CompactionStore = Record<string, ManualCompactionCheckpoint>;

export interface ManualCompactionResult {
  checkpoint: ManualCompactionCheckpoint;
  droppedTurns: number;
  keptTurns: number;
  beforeTokens: number;
  afterTokens: number;
}

export type ManualCompactionOutcome =
  | { ok: true; result: ManualCompactionResult }
  | { ok: false; error: string };

let writeChain: Promise<void> = Promise.resolve();

async function readStore(dataDirectory: string): Promise<CompactionStore> {
  try {
    const source = await readFile(join(dataDirectory, MANUAL_COMPACTION_FILE), "utf8");
    const parsed = JSON.parse(source) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const store: CompactionStore = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value !== "object" || value === null) continue;
      const record = value as Partial<ManualCompactionCheckpoint>;
      if (typeof record.throughTurnId !== "string" || typeof record.summary !== "string") continue;
      store[key] = {
        conversationId: typeof record.conversationId === "string" ? record.conversationId : key,
        at: typeof record.at === "string" ? record.at : new Date(0).toISOString(),
        throughTurnId: record.throughTurnId,
        throughStartedAt: typeof record.throughStartedAt === "string" ? record.throughStartedAt : "",
        droppedTurns: typeof record.droppedTurns === "number" ? record.droppedTurns : 0,
        keptTurns: typeof record.keptTurns === "number" ? record.keptTurns : 0,
        summary: record.summary,
        estimatedTokensBefore: typeof record.estimatedTokensBefore === "number" ? record.estimatedTokensBefore : 0,
        estimatedTokensAfter: typeof record.estimatedTokensAfter === "number" ? record.estimatedTokensAfter : 0,
      };
    }
    return store;
  } catch (error: unknown) {
    if (isMissingFile(error)) return {};
    throw error;
  }
}

export async function readManualCompaction(
  dataDirectory: string,
  conversationId: string,
): Promise<ManualCompactionCheckpoint | undefined> {
  const store = await readStore(dataDirectory);
  return store[conversationIdOf(conversationId)];
}

async function writeStore(dataDirectory: string, store: CompactionStore): Promise<void> {
  await mkdir(dataDirectory, { recursive: true });
  const target = join(dataDirectory, MANUAL_COMPACTION_FILE);
  const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temp, `${JSON.stringify(store, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await rename(temp, target);
}

function trim(text: string, limit: number): string {
  const compact = text.replace(/\s+/g, " ").trim();
  return compact.length <= limit ? compact : `${compact.slice(0, Math.max(1, limit - 1))}…`;
}

/**
 * Summarise older completed turns of one conversation, newest kept verbatim.
 * The tail keeps about 55% of the transcript's characters (at least the newest
 * turn, and at least one older turn must be dropped). The split is
 * deterministic, so repeating it before new turns arrive is idempotent; after
 * new turns it folds them into the tail and re-summarises older ones.
 * 摘要某个对话较早的已完成回合，最新回合保留原文。尾部保留约 55% 的转录字符（至少保留最新
 * 一回合，且至少压缩掉一个较早回合）。切分是确定性的：新回合到来前重复点击结果不变，
 * 有新回合后会把它并入尾部并重新摘要较早内容。
 */
export async function compactMainAgentConversation(
  dataDirectory: string,
  conversationId: string,
): Promise<ManualCompactionOutcome> {
  const normalized = conversationIdOf(conversationId);
  const records = (await readMainAgentTurnRecords(dataDirectory))
    .filter((record) => conversationIdOf(record.conversationId) === normalized)
    .filter((record) => record.status === "completed" && (record.reply ?? "").trim().length > 0)
    .sort((left, right) => Date.parse(left.startedAt) - Date.parse(right.startedAt));
  if (records.length < 2) {
    return { ok: false, error: "At least two completed turns are needed before a manual compaction." };
  }
  const pairs = records.map((record) => ({
    record,
    user: record.text,
    assistant: record.reply ?? "",
  }));
  const totalChars = pairs.reduce((sum, pair) => sum + pair.user.length + pair.assistant.length, 0);
  const keepBudget = Math.max(1, Math.floor(totalChars * 0.55));
  const kept: typeof pairs = [];
  let keptChars = 0;
  for (let index = pairs.length - 1; index >= 0; index -= 1) {
    const pair = pairs[index]!;
    const size = pair.user.length + pair.assistant.length;
    // Always keep the newest turn and always drop at least one older turn.
    // 始终保留最新一回合，且始终至少压缩掉一个较早回合。
    if (kept.length > 0 && keptChars + size > keepBudget) break;
    if (index === 0) break;
    kept.unshift(pair);
    keptChars += size;
  }
  const dropped = pairs.slice(0, pairs.length - kept.length);
  if (dropped.length === 0 || kept.length === 0) {
    return { ok: false, error: "There is no older history to compact yet." };
  }
  // Prefer the newest dropped turns when the summary has to be capped: the
  // current goal should survive even when 24 turns are compressed at once.
  // 摘要需要截断时优先保留较新的被压缩回合：即使一次压缩 24 回合，当前目标也应保留。
  const lines: string[] = [];
  let used = 0;
  const lineBudget = 4_000;
  for (let index = dropped.length - 1; index >= 0; index -= 1) {
    const pair = dropped[index]!;
    const line = `- ${trim(pair.user, 200)} → ${trim(pair.assistant, 240)}`;
    if (lines.length > 0 && used + line.length + 1 > lineBudget) break;
    lines.unshift(line);
    used += line.length + 1;
  }
  const summary = `${COMPACTION_PREAMBLE}\n${lines.join("\n")}`;
  const beforeMessages: AgentMessage[] = pairs.flatMap((pair) => [
    { role: "user" as const, content: pair.user },
    { role: "assistant" as const, content: pair.assistant },
  ]);
  const afterMessages: AgentMessage[] = [
    { role: "system", content: summary },
    ...kept.flatMap((pair) => [
      { role: "user" as const, content: pair.user },
      { role: "assistant" as const, content: pair.assistant },
    ]),
  ];
  const beforeTokens = estimateMessages(beforeMessages);
  const afterTokens = estimateMessages(afterMessages);
  const lastDropped = dropped[dropped.length - 1]!.record;
  const checkpoint: ManualCompactionCheckpoint = {
    conversationId: normalized,
    at: new Date().toISOString(),
    throughTurnId: lastDropped.id,
    throughStartedAt: lastDropped.startedAt,
    droppedTurns: dropped.length,
    keptTurns: kept.length,
    summary,
    estimatedTokensBefore: beforeTokens,
    estimatedTokensAfter: afterTokens,
  };
  const write = writeChain.then(async () => {
    const store = await readStore(dataDirectory);
    store[normalized] = checkpoint;
    await writeStore(dataDirectory, store);
  });
  writeChain = write.catch(() => undefined);
  await write;
  return {
    ok: true,
    result: { checkpoint, droppedTurns: dropped.length, keptTurns: kept.length, beforeTokens, afterTokens },
  };
}

/**
 * Messages a checkpoint contributes to a rebuilt history: the summary note as
 * one system message, followed by the turns kept verbatim.
 * 检查点在重建历史中贡献的消息：一条摘要 system 消息，后接保留原文的回合。
 */
export function compactionSummaryMessage(checkpoint: ManualCompactionCheckpoint): AgentMessage {
  return { role: "system", content: checkpoint.summary };
}

function isMissingFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error
    && (error as { code?: unknown }).code === "ENOENT";
}

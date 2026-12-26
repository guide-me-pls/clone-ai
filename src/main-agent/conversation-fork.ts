/**
 * Forking a conversation at a completed turn.
 *
 * A fork is a ledger-level copy: the source conversation's settled rows up to
 * and including the chosen turn are appended under a new conversation id, so
 * the new conversation opens with the same history the source had at that
 * point and can diverge from there without touching the source. Runs,
 * memories and locks are deliberately not carried over — nothing in the turn
 * ledger holds them, and a fork that inherited a live lock would deadlock the
 * conversation it was meant to start.
 *
 * 在一个已完成的回合处分叉对话。
 *
 * 分叉是台账层面的复制：源对话在所选回合（含该回合）之前的已定型行，会以新的对话 id 追加，
 * 因此新对话打开时拥有源对话在那一刻的同一份历史，并可以从那里分道扬镳而不触碰源对话。
 * Run、记忆与锁刻意不继承——回合台账里本就不持有它们，而继承活锁的分叉会让它本要开启的
 * 对话死锁。
 */
import type { JournalStore } from "../core/journal.ts";
import { createJournalStore } from "../core/sqlite-journal.ts";
import { conversationIdOf, parseConversationId } from "./conversation.ts";
import { appendMainAgentTurnRecord, readMainAgentTurnRecords, type MainAgentTurnRecord } from "./turn-audit.ts";

export interface ConversationForkResult {
  /** The new conversation id. 新的对话 id。 */
  conversationId: string;
  /** How many ledger rows were copied. 复制了多少行台账。 */
  copiedTurns: number;
  sourceConversationId: string;
  /** The turn that was forked at. 分叉所处的回合。 */
  turnId: string;
  /**
   * Set when the rows were copied but the `conversation.forked` journal event
   * could not be written; the copied history is usable, the audit is not.
   * 当行已复制但 `conversation.forked` Journal 事件写不进去时设置；复制出的历史可用，审计不可用。
   */
  journalError?: string;
}

export type ConversationForkOutcome =
  | { ok: true; result: ConversationForkResult }
  | { ok: false; error: string };

/** Forks `conversationId` at `turnId` into `newConversationId`. 从 conversationId 的 turnId 处分叉出 newConversationId。 */
export async function forkConversation(
  dataDirectory: string,
  input: { conversationId: string; turnId: string; newConversationId: string },
): Promise<ConversationForkOutcome> {
  const parsed = parseConversationId(input.newConversationId);
  if (!parsed.ok) return { ok: false, error: parsed.error };
  const sourceConversationId = conversationIdOf(input.conversationId);
  if (parsed.id === sourceConversationId) {
    return { ok: false, error: `newConversationId must differ from the source conversation ${sourceConversationId}.` };
  }

  let records: MainAgentTurnRecord[];
  try {
    records = await readMainAgentTurnRecords(dataDirectory);
  } catch (error: unknown) {
    return { ok: false, error: `the turn ledger could not be read: ${errorMessage(error)}` };
  }
  if (records.some((record) => conversationIdOf(record.conversationId) === parsed.id)) {
    return { ok: false, error: `newConversationId must name a new conversation; ${parsed.id} already has turns.` };
  }

  // The index travels with each row so rows sharing a `startedAt` keep their
  // ledger order instead of being reshuffled by the sort.
  // 每个行都带着自己的下标，使 `startedAt` 相同的行保持台账顺序，而不是被排序打乱。
  const sourceRows = records
    .map((record, index) => ({ record, index }))
    .filter((entry) => conversationIdOf(entry.record.conversationId) === sourceConversationId)
    .sort((left, right) => compareStartedAt(left.record, right.record) || left.index - right.index)
    .map((entry) => entry.record);
  if (sourceRows.length === 0) {
    return { ok: false, error: `conversation ${sourceConversationId} has no turns to fork.` };
  }

  const cutIndex = sourceRows.findIndex((record) => record.id === input.turnId);
  if (cutIndex === -1) {
    return { ok: false, error: `turn ${input.turnId} is not part of conversation ${sourceConversationId}.` };
  }
  const forkPoint = sourceRows[cutIndex]!;
  if (forkPoint.status !== "completed") {
    return {
      ok: false,
      error: `turn ${forkPoint.id} cannot be forked: its status is ${forkPoint.status}, not completed.`,
    };
  }
  if (!hasVisibleReply(forkPoint)) {
    return {
      ok: false,
      error: `turn ${forkPoint.id} cannot be forked: its status is completed but it carries no visible reply.`,
    };
  }

  // A started, failed or interrupted row has no settled content, so the fork
  // keeps only what the new conversation could actually read as history.
  // started、failed 或 interrupted 的行没有已定型的内容，因此分叉只保留新对话真正能当作历史读取的行。
  const selected = sourceRows.slice(0, cutIndex + 1).filter(isCopyable);
  let copiedTurns = 0;
  let appendFailure: string | undefined;
  for (const row of selected) {
    try {
      await appendMainAgentTurnRecord(dataDirectory, { ...row, conversationId: parsed.id });
      copiedTurns += 1;
    } catch (error: unknown) {
      appendFailure = errorMessage(error);
    }
  }
  if (copiedTurns === 0) {
    const detail = appendFailure === undefined ? "" : `: ${appendFailure}`;
    return { ok: false, error: `no turns were copied into ${parsed.id}${detail}` };
  }

  const at = new Date().toISOString();
  let journalError: string | undefined;
  let journal: JournalStore | undefined;
  try {
    journal = createJournalStore(dataDirectory);
    await journal.append({
      type: "conversation.forked",
      payload: {
        schemaVersion: 1,
        sourceConversationId,
        turnId: input.turnId,
        conversationId: parsed.id,
        copiedTurns,
        at,
      },
    });
  } catch (error: unknown) {
    // The copied rows are already durable, so a journal failure degrades the
    // audit and is reported on the result instead of discarding the history.
    // 复制的行已经落盘，因此 Journal 失败只是让审计降级，并通过结果上报，而不是丢弃这段历史。
    journalError = `the conversation.forked journal event was not written: ${errorMessage(error)}`;
  } finally {
    (journal as { close?: () => void } | undefined)?.close?.();
  }

  return {
    ok: true,
    result: {
      conversationId: parsed.id,
      copiedTurns,
      sourceConversationId,
      turnId: input.turnId,
      ...(journalError === undefined ? {} : { journalError }),
    },
  };
}

/** A completed row whose reply the new conversation can actually read. 新对话真正能读到回复的已完成行。 */
function isCopyable(record: MainAgentTurnRecord): boolean {
  return record.status === "completed" && hasVisibleReply(record);
}

function hasVisibleReply(record: MainAgentTurnRecord): boolean {
  return typeof record.reply === "string" && record.reply.trim().length > 0;
}

function compareStartedAt(left: MainAgentTurnRecord, right: MainAgentTurnRecord): number {
  const leftAt = Date.parse(left.startedAt);
  const rightAt = Date.parse(right.startedAt);
  if (Number.isFinite(leftAt) && Number.isFinite(rightAt) && leftAt !== rightAt) return leftAt - rightAt;
  if (left.startedAt === right.startedAt) return 0;
  return left.startedAt < right.startedAt ? -1 : 1;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

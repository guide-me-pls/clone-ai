/**
 * Conversation memory as a thin wrapper over MemoryPipeline: the merge point
 * (recordConversationRequest) lives with the worker, the draining lives here,
 * and both read the journal so a restart loses nothing.
 *
 * 把对话记忆作为 MemoryPipeline 的薄包装：合并点（recordConversationRequest）与 Worker 放在一起，
 * 排空逻辑在这里，两者都读 Journal，因此重启不会丢东西。
 */
import { randomUUID } from "node:crypto";

import type { JournalStore } from "../core/journal.ts";
import type { WorkspaceLockOptions } from "../core/workspace-lock.ts";
import { readTypes } from "../core/journal-types.ts";
import type { Evidence, MemoryCandidate, NewJournalEvent } from "../core/contracts.ts";
import { conversationJobsFromEvents, type ConversationTurn } from "./conversation-memory-worker.ts";
import type { MemoryPipeline } from "./memory-pipeline.ts";

const CONVERSATION_TYPES = [
  "memory.conversation.requested",
  "memory.conversation.extracted",
  "evidence.recorded",
  "memory.candidate.proposed",
  "memory.candidate.extracted",
] as const;

export class ConversationMemoryPipeline {
  readonly #journal: JournalStore;
  readonly #pipeline: MemoryPipeline;

  constructor(journal: JournalStore, pipeline: MemoryPipeline) {
    this.#journal = journal;
    this.#pipeline = pipeline;
  }

  /**
   * Accumulates one owner/assistant exchange into the pending conversation
   * batch. Only user text becomes evidence; the assistant's reply is context
   * the miner reads through the task objective, never a citation.
   * 把一次所有者/Assistant 交流累积到待处理的对话批次中。只有所有者的文字成为证据；Assistant
   * 的回复是提炼器通过任务目标读到的上下文，永不作为引用。
   */
  async record(input: { session: string; turns: readonly ConversationTurn[]; objective: string }): Promise<void> {
    await recordConversationTurn(this.#journal, input);
  }

  /** Drains every un-mined conversation batch, oldest first. 按从旧到新的顺序排空每个尚未提炼的对话批次。 */
  async processDue(options: WorkspaceLockOptions = {}): Promise<MemoryCandidate[]> {
    const drained: MemoryCandidate[] = [];
    // Conversation mining reads only its own request/extraction markers and the
    // evidence each request cites.
    // 对话提炼只读自己的请求/提炼标记，以及每个请求引用的证据。
    for (const job of conversationJobsFromEvents(await readTypes(this.#journal, CONVERSATION_TYPES))) {
      const candidates = await this.#pipeline.processJob(job, options);
      await this.#journal.append({
        type: "memory.conversation.extracted",
        runId: job.run.id,
        payload: { count: candidates.length, turns: job.evidence.length },
      });
      drained.push(...candidates);
    }
    return drained;
  }
}

/**
 * Append the request and its evidence in one batch. A crash between the two
 * appends would leave a request with no evidence, and the job builder would
 * skip it forever; one durable batch makes the pair atomic.
 * 在一个批次里追加请求与证据。两次追加之间崩溃会留下没有证据的请求，任务构建器会永远跳过它；
 * 一个持久批次使两者原子化。
 */
export async function recordConversationTurn(
  journal: JournalStore,
  input: { session: string; turns: readonly ConversationTurn[]; objective: string },
): Promise<void> {
  const userTurns = input.turns.filter((turn) => turn.speaker === "user" && turn.text.trim().length > 0);
  if (userTurns.length === 0) return;
  await journal.reload?.();
  const runId = `conversation:${input.session}:${randomUUID().slice(0, 8)}`;
  const request: NewJournalEvent = {
    type: "memory.conversation.requested",
    runId,
    payload: { session: input.session, taskObjective: input.objective },
  };
  // Locators are session-wide monotonic positions, not batch-local indices:
  // `${session}#0` written by two separate batches collided and mixed unrelated
  // batches into each other's neighbour window during source readback.
  // locator 使用会话内单调递增位置而非批内下标：不同批次各自写 `${session}#0`
  // 会互相撞号，把不相关的批次混进彼此的邻居窗口。
  const priorSessionEvidence = (await readTypes(journal, ["evidence.recorded"]))
    .filter((event) => {
      const payload = event.payload as { locator?: unknown } | undefined;
      return typeof payload?.locator === "string" && payload.locator.startsWith(`${input.session}#`);
    }).length;
  const evidence: Evidence[] = userTurns.map((turn, index) => ({
    id: `conv:${input.session}:${runId.split(":").at(-1)}:${index}`,
    runId,
    stepId: "conversation",
    producedBy: "owner",
    kind: "observation",
    summary: turn.text.trim().slice(0, 600),
    locator: `${input.session}#${priorSessionEvidence + index}`,
    createdAt: turn.at,
  }));
  const events: NewJournalEvent[] = [
    request,
    ...evidence.map((item) => ({ type: "evidence.recorded" as const, runId, payload: item })),
  ];
  if (journal.appendBatch === undefined) {
    throw new Error("The journal cannot atomically record conversation evidence.");
  }
  await journal.appendBatch(events);
}

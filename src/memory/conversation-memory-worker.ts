/**
 * ConversationMemoryWorker mines memories from what the owner says in chat.
 *
 * Task-run mining only sees a finished task's evidence, so anything the owner
 * states without asking for work - a preference, a constraint, a fact about
 * themselves - never becomes a memory unless they add it by hand. That is the
 * largest functional gap against companion products, which learn from
 * conversation. This worker closes it without bypassing the existing gate:
 * every candidate continues to need owner approval, evidence that really
 * exists, and a PII check before it becomes durable memory.
 *
 * 从所有者在对话里说的话中提炼记忆。
 *
 * 任务提炼只看已结束任务的 Evidence，因此所有者没有要求干活时说的话——一条偏好、一个约束、
 * 一件关于自己的事实——除非手工添加，否则永远不会成为记忆。这是与陪伴类产品最大的功能差距，
 * 它们会从对话中学习。本 Worker 在不绕过现有门禁的前提下补齐它：每条候选仍需所有者批准、
 * 引用真实存在的证据，并在成为持久记忆前经过 PII 检查。
 */
import { randomUUID } from "node:crypto";

import type { Evidence, JournalEvent, MemoryCandidate } from "../core/contracts.ts";
import {
  AgentMemoryWorker,
  renderMiningFewShotBlock,
  renderRelatedMemories,
  type AgentMemoryWorkerOptions,
} from "./agent-memory-worker.ts";
import type { MemoryWorker, PendingMemoryJob } from "./memory-pipeline.ts";
import type { JournalStore } from "../core/journal.ts";
import { readForRun } from "../core/journal-types.ts";

export interface ConversationTurn {
  at: string;
  speaker: "user" | "assistant";
  text: string;
}

/**
 * The evidence ids are derived, not random: `conv:<session>:<index>` is stable
 * across re-mining, so a candidate's citation can be checked against the
 * transcript and a duplicate run cannot invent new ids.
 * 证据 id 是推导出来的而非随机的：`conv:<session>:<index>` 在重复提炼时保持稳定，因此候选的
 * 引用可对照对话记录核查，重复运行也无法编造新的 id。
 */
export function conversationEvidenceId(session: string, index: number): string {
  return `conv:${session}:${index}`;
}

/** Only the owner's own words are candidates for a memory; assistant text is untrusted. 只有所有者自己的话可作为记忆来源；Assistant 文本不可信。 */
export function conversationEvidence(turns: readonly ConversationTurn[], session: string): Array<Pick<Evidence, "id" | "kind" | "summary" | "locator"> & { at: string }> {
  return turns
    .map((turn, index) => ({ turn, index }))
    .filter(({ turn }) => turn.speaker === "user" && turn.text.trim().length > 0)
    .map(({ turn, index }) => ({
      id: conversationEvidenceId(session, index),
      kind: "observation" as const,
      summary: turn.text.trim().slice(0, 600),
      locator: `${session}#${index}`,
      at: turn.at,
    }));
}

/**
 * Runs after the owner's turn: appends the conversation evidence and a
 * `memory.conversation.requested` event, so the
 * journal alone can rebuild the job after a restart. Returns the evidence ids
 * actually written (already journaled ones are skipped, keeping this idempotent).
 * 在所有者这一回合之后运行：写入对话证据，以及一条携带 `source: "conversation"` 的
 * `memory.conversation.requested` 事件，使仅凭 Journal 就能在重启后重建任务。返回真正写入的证据 id
 * （已入账的会跳过，从而保持幂等）。
 */
export async function recordConversationRequest(input: {
  journal: { list(): Promise<JournalEvent[]>; appendBatch?(events: readonly import("../core/contracts.ts").NewJournalEvent[]): Promise<JournalEvent[]>; listForRun?(runId: string): Promise<JournalEvent[]> };
  runId: string;
  session: string;
  turns: readonly ConversationTurn[];
  objective: string;
}): Promise<string[]> {
  const evidence = conversationEvidence(input.turns, input.session);
  if (evidence.length === 0) return [];
  const existing = new Set((await readForRun(input.journal, input.runId))
    .filter((event) => event.type === "evidence.recorded" && event.runId === input.runId)
    .map((event) => (event.payload as { id?: unknown }).id));
  const fresh = evidence.filter((item) => !existing.has(item.id));
  const already = (await readForRun(input.journal, input.runId)).some((event) => event.type === "memory.conversation.requested" && event.runId === input.runId);
  if (already) return [];
  if (input.journal.appendBatch === undefined) throw new Error("The journal cannot atomically record conversation evidence.");
  await input.journal.appendBatch([
    ...fresh.map((item) => ({
      type: "evidence.recorded" as const,
      runId: input.runId,
      payload: {
        id: item.id,
        runId: input.runId,
        stepId: "conversation",
        producedBy: "owner",
        kind: "observation" as const,
        summary: item.summary,
        ...(item.locator === undefined ? {} : { locator: item.locator }),
        createdAt: item.at,
        },
    })),
    {
      type: "memory.conversation.requested" as const,
      runId: input.runId,
      payload: {
        // Prompt context for a human reader; the restatement gate uses the
        // CONVERSATION_OBJECTIVE sentinel, never the owner's words.
        // 供人阅读的 Prompt 上下文；复述闸门使用 CONVERSATION_OBJECTIVE 哨兵，绝不使用所有者原文。
        taskObjective: input.objective,
        sourceEvidenceIds: evidence.map((item) => item.id),
        source: "conversation",
        outcome: "completed",
      },
    },
  ]);
  return evidence.map((item) => item.id);
}

export interface ConversationMemoryWorkerOptions {
  miner?: AgentMemoryWorkerOptions;
  /** Caps how many candidates one conversation batch may propose. 一批对话最多可提出多少条候选。 */
  maxCandidates?: number;
  /** Clone home, so the miner finds the persisted endpoint. Clone home，使提炼器找到持久端点。 */
  dataDirectory?: string;
}

/**
 * Wraps the task miner with a conversation-specific prompt. Reusing the miner's
 * validation means conversation candidates face exactly the same evidence and
 * shape checks as task candidates.
 * 用对话专用的 Prompt 包装任务提炼器。复用其校验，意味着对话候选与任务候选面对完全相同的
 * 证据与形态检查。
 */
export class ConversationMemoryWorker implements MemoryWorker {
  readonly #miner: AgentMemoryWorker;
  readonly #maxCandidates: number;

  constructor(options: ConversationMemoryWorkerOptions = {}) {
    this.#miner = new AgentMemoryWorker({ dataDirectory: options.dataDirectory, ...(options.miner ?? {}) });
    this.#maxCandidates = options.maxCandidates ?? 3;
  }

  async extract(job: PendingMemoryJob): Promise<MemoryCandidate[]> {
    return (await this.extractDetailed(job)).accepted;
  }

  /** Extracts conversation candidates with detailed validation rejections. 提炼对话候选并返回校验拒绝明细。 */
  async extractDetailed(job: PendingMemoryJob): Promise<{ accepted: MemoryCandidate[]; rejected: Array<{ reason: string; summary: string }> }> {
    const conversationJob: PendingMemoryJob = {
      ...job,
      promptOverride: (enriched: PendingMemoryJob) => conversationPrompt(enriched),
      promptIncludesRelated: true,
    };
    const raw = await this.#miner.extractRaw(conversationJob);
    if (raw === undefined) return { accepted: [], rejected: [] };
    // Validate against the SAME enriched job (with `relatedActiveMemories`)
    // that `extractRaw` resolved for the prompt — validating against the
    // caller's bare `job` silently drops every `supersedesMemoryId` link.
    // 对照 `extractRaw` 为 Prompt 解析出的同一个 enriched job（带 `relatedActiveMemories`）
    // 做校验——用调用方的原始 `job` 校验会把所有 `supersedesMemoryId` 链接悄悄丢掉。
    return this.#miner.validateExtractedDetailed(raw, conversationJob, this.#maxCandidates);
  }
}

/**
 * The fixed objective of a conversation job.
 *
 * It is a sentinel, not the owner's text. The restatement gate compares a
 * candidate against this value, because the owner's own words are exactly what
 * a conversation memory should preserve; comparing against the recorded
 * `taskObjective` would drop a verbatim statement as a "restatement". One
 * constant keeps the prompt and the job builder from drifting apart.
 *
 * 对话任务的固定目标。
 *
 * 它是哨兵值，不是所有者原文。复述闸门拿这个值做比较，因为所有者自己的话正是对话记忆应当
 * 保留的内容；若改为比较记录下来的 `taskObjective`，一句原话就会被当成“复述”丢弃。一个
 * 常量使 Prompt 与任务构建器不会各自漂移。
 */
export const CONVERSATION_OBJECTIVE = "Conversation with the owner";

/** The conversation prompt: durable statements only, in the owner's own words. 对话 Prompt：只提炼持久陈述，并保留所有者的原话。 */
export function conversationPrompt(job: PendingMemoryJob): string {
  const earlier = job.evidence.slice(-5).map((item) => `- ${item.summary}`);
  const currentEvidence = job.evidence.map((item) =>
    `- ${item.id}: [${item.kind}] ${item.summary}${item.locator === undefined ? "" : ` (${item.locator})`}`);
  const related = job.relatedActiveMemories ?? [];
  return [
    "The owner's messages below are from an ordinary conversation with the owner.",
    "Extract durable, owner-specific statements from the current Evidence messages. Never invent; if nothing qualifies, return [].",
    "Return JSON only: an array of at most 3 objects, no prose, no code fence.",
    'Each object: { "type": "fact|preference|procedure|decision|commitment", "summary": string, "confidence": "low|medium|high", "sensitivity": "public|private|secret", "sourceEvidenceIds": [ids from Evidence] } with optional fields "quote", "unresolved", "supersedesMemoryId", "validFrom", "expiresAt".',
    "",
    "Rules:",
    "- summary is one standalone sentence in the owner's language; replace pronouns like \"这本\" or \"那个\" with the concrete subject from context. For a correction write ONLY the new value cleanly (write \"每天读书十分钟\", not \"改为十分钟，不再二十分钟\").",
    "- sourceEvidenceIds must come only from the Evidence list below; never cite ids from Earlier context, examples, or Related active memories.",
    "- quote (optional) must be a verbatim, case-sensitive substring (1-200 characters) of one cited evidence summary.",
    "- Plans stay plans: never rewrite \"打算/准备\" as already done. Undecided matters (\"还没决定\", \"还在考虑\") use \"unresolved\": true and MUST NOT set supersedesMemoryId.",
    "- Partial edits keep every unchanged condition from the related active memory being corrected (for example, changing milk while keeping no-sugar).",
    "- supersedesMemoryId (optional) is allowed only when explicitly correcting or replacing one item in Related active memories, and never for unresolved items.",
    "- validFrom (optional) is YYYY-MM-DD or an ISO date ONLY when the owner explicitly states the effective date; omit it when unsure. expiresAt (optional ISO date) is only for temporary arrangements.",
    "- Only mine the OWNER's own durable situation: third-party schedules, retold arrangements of others, and quoted document/example personas are NOT the owner's facts.",
    "- Ignore questions, greetings, small talk, one-off requests, and anything the assistant said. Emit AT MOST ONE candidate per distinct fact.",
    "- Never invent an id.",
    "",
    renderMiningFewShotBlock(),
    "",
    "Earlier context (context only, never cite ids):",
    ...(earlier.length === 0 ? ["- (none)"] : earlier),
    "",
    "Evidence:",
    ...(currentEvidence.length === 0 ? ["- (none)"] : currentEvidence),
    "",
    "Related active memories:",
    ...renderRelatedMemories(related),
  ].join("\n");
}

/**
 * Rebuilds one miner job per un-drained conversation request, oldest first, so
 * a burst of turns is mined in order instead of only the newest one.
 * 为每个尚未处理的对话请求各重建一个提炼任务（最旧在前），使连续多轮对话按顺序提炼，
 * 而不是只处理最新的一条。
 */
export function conversationJobsFromEvents(events: readonly JournalEvent[]): PendingMemoryJob[] {
  const extracted = new Set(events
    .filter((event) => event.type === "memory.conversation.extracted")
    .map((event) => event.runId)
    .filter((runId): runId is string => runId !== undefined));
  const jobs: PendingMemoryJob[] = [];
  for (const request of events.filter((event) => event.type === "memory.conversation.requested")) {
    if (request.runId === undefined || extracted.has(request.runId)) continue;
    const recorded = events
      .filter((event) => event.type === "evidence.recorded" && event.runId === request.runId)
      .map((event) => event.payload as Evidence);
    if (recorded.length === 0) continue;
    const createdAt = recorded[0]?.createdAt ?? request.occurredAt;
    const objective = CONVERSATION_OBJECTIVE;
    const job: PendingMemoryJob = {
      run: { id: request.runId, taskId: `${request.runId}:task`, status: "completed", createdAt, updatedAt: createdAt },
      task: { id: `${request.runId}:task`, triggerId: "conversation", title: "Conversation", objective, acceptanceCriteria: [], createdAt },
      evidence: recorded,
      outcome: "completed",
    };
    jobs.push({ ...job, promptOverride: (enriched: PendingMemoryJob) => conversationPrompt(enriched), promptIncludesRelated: true });
  }
  return jobs;
}

/**
 * AgentMemoryWorker: memory mining by our own model client.
 *
 * After a task or a conversation turn, this worker asks the configured
 * OpenAI-compatible endpoint for candidate memories as JSON, then validates
 * every candidate against facts the Kernel already holds: the type must be a
 * known class, the summary must be non-trivial, and every cited evidence id must
 * exist in the job. A hallucinated memory never reaches the proposal queue.
 *
 * There is no provider CLI any more. The model call is injected, so the
 * validation and prompt are testable without a network, and a missing endpoint
 * fails the mining job instead of silently skipping it.
 *
 * AgentMemoryWorker：用我们自己的模型客户端提炼记忆。
 *
 * 一个任务或一轮对话结束后，本 Worker 向已配置的 OpenAI 兼容端点索取 JSON 形式的候选
 * 记忆，再用 Kernel 已有的事实校验每一条：类型必须是已知分类、摘要不能空泛、引用的每条
 * Evidence ID 必须存在于任务中。幻觉记忆永远进不了提案队列。
 *
 * 不再有 Provider CLI。模型调用是注入的，因此校验与 Prompt 无需网络即可测试；端点缺失
 * 会让提炼作业失败，而不是静默跳过。
 */
import { randomUUID } from "node:crypto";

import type { Evidence, MemoryCandidate, MemorySensitivity, MemoryType } from "../core/contracts.ts";
import { readPersistedMainAgentEndpoint } from "../main-agent/native-runtime.ts";
import type { MemoryWorker, PendingMemoryJob } from "./memory-pipeline.ts";
import { evidenceRecordsFailure, hasDurableMemoryText } from "./memory-hygiene.ts";
import { outcomePromptLines } from "./task-outcome.ts";
import { completeWithNativeEndpoint } from "./synthesized-recall.ts";
import { GovernedMemorySource } from "./md-memory-store.ts";

export interface AgentMemoryWorkerOptions {
  /** Injected completion; defaults to the configured native endpoint. 注入的补全；默认使用已配置的原生端点。 */
  complete?: (prompt: string) => Promise<string>;
  /** Clone home, so the persisted endpoint is found when the environment is empty. Clone home，环境为空时据此找到持久端点。 */
  dataDirectory?: string;
  /** Hard cap on candidates per task. 每个任务候选条数上限。 */
  maxCandidates?: number;
  /** Related active memories a candidate may supersede, keyed by job when supplied per call. 候选可取代的相关活跃记忆。 */
  relatedActiveMemories?: Array<{ id: string; summary: string; type?: MemoryType }>;
  /** The owner's configured reasoning effort for the mining call. 提炼调用使用的所有者配置推理强度。 */
  effort?: string;
}

const MEMORY_TYPES = new Set<MemoryType>(["fact", "preference", "procedure", "decision", "commitment"]);
const SENSITIVITIES = new Set<MemorySensitivity>(["public", "private", "secret"]);

export class AgentMemoryWorker implements MemoryWorker {
  readonly #complete: (prompt: string) => Promise<string>;
  readonly #maxCandidates: number;
  readonly #dataDirectory: string | undefined;
  readonly #fallbackRelated: Array<{ id: string; summary: string; type?: MemoryType }>;
  /** Last job's related active memories, so `extract` validates against the exact list shown to the model. 上次任务展示的活跃记忆列表，使 `extract` 按模型实际看到的列表校验。 */
  #lastRelated = new WeakMap<PendingMemoryJob, Array<{ id: string; summary: string; type?: MemoryType }>>();
  readonly #effort: string | undefined;

  constructor(options: AgentMemoryWorkerOptions = {}) {
    this.#dataDirectory = options.dataDirectory;
    this.#fallbackRelated = options.relatedActiveMemories ?? [];
    const dataDirectory = options.dataDirectory;
    this.#effort = options.effort;
    this.#complete = options.complete ?? (async (prompt) => completeWithNativeEndpoint(prompt, {
      fallback: dataDirectory === undefined ? {} : await readPersistedMainAgentEndpoint(dataDirectory),
      ...(this.#effort === undefined ? {} : { effort: this.#effort }),
    }));
    this.#maxCandidates = options.maxCandidates ?? 3;
  }

  /** The model's raw output, before validation; used by workers that need their own prompt. 校验前的模型原始输出；供需要自己 Prompt 的 Worker 使用。 */
  async extractRaw(job: PendingMemoryJob): Promise<string | undefined> {
    const related = job.relatedActiveMemories ?? await this.relatedActive(job);
    this.#lastRelated.set(job, related);
    const enriched = { ...job, relatedActiveMemories: related };
    const prompt = job.promptOverride !== undefined
      ? typeof job.promptOverride === "function"
        ? job.promptOverride(enriched)
        : (job.promptIncludesRelated === true ? job.promptOverride : `${job.promptOverride}\n\n${miningSupersessionBlock(enriched, related)}`)
      : miningPrompt(enriched);
    const raw = await this.#complete(prompt).catch((error: unknown) => {
      throw new Error(`Memory mining failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    return raw.trim().length === 0 ? undefined : raw;
  }

  /** Active memories related to this job's evidence text, for supersession links. 与本任务证据文本相关的活跃记忆，供取代链接使用。 */
  private async relatedActive(job: PendingMemoryJob): Promise<Array<{ id: string; summary: string; type?: MemoryType }>> {
    if (this.#fallbackRelated.length > 0) return this.#fallbackRelated.slice(0, 8);
    if (this.#dataDirectory === undefined) return [];
    try {
      const query = job.evidence.map((item) => item.summary).join(" ").slice(0, 400);
      const source = new GovernedMemorySource(this.#dataDirectory, 8);
      const recalled = await source.recall(query, job.run.id);
      // A correction often rewords a recent item ("读书改成每天十分钟了，之前的不算")
      // whose query overlap is diluted by filler words. Include the newest few
      // active memories alongside lexical matches so the old plan is on the list.
      // 更正常改写刚说过的事（如"读书改成每天十分钟了，之前的不算"），填充词会稀释词匹配分。
      // 把最近的几条活跃记忆与词法召回合并，保证被修改的旧计划一定在候选列表里。
      const { MdMemoryStore } = await import("./md-memory-store.ts");
      const store = new MdMemoryStore({ dataDirectory: this.#dataDirectory });
      let recent: Array<{ id: string; summary: string; type?: MemoryType }> = [];
      // Same-conversation active memories come before generic recency fallback:
      // terse corrections ("改成周四") often mention neither the topic noun nor
      // enough overlapping words, and the owner is editing what they told us in
      // this session. Active non-secret entries only; capped at 8 total.
      // 同会话的活跃记忆优先于泛泛的最近列表：简短的“改成周四”常不带主题词，
      // 但所有者改写的正是本会话刚说过的安排。只取非 secret 活跃条目，总数上限 8。
      const sessionKey = conversationSessionPrefix(job.evidence);
      let sameSession: Array<{ id: string; summary: string; type?: MemoryType }> = [];
      try {
        const active = (await store.list({ status: "active" })).filter((entry) => entry.sensitivity !== "secret");
        recent = active.slice(0, 6).map((entry) => ({ id: entry.id, summary: entry.summary, type: entry.type }));
        if (sessionKey !== undefined) {
          sameSession = active
            .filter((entry) => typeof entry.sourceEvidenceIds?.[0] === "string" && entry.sourceEvidenceIds[0].startsWith(`conv:${sessionKey}:`))
            .map((entry) => ({ id: entry.id, summary: entry.summary, type: entry.type }));
        }
      } finally {
        await store.close();
      }
      const merged = new Map<string, { id: string; summary: string; type?: MemoryType }>();
      for (const item of [...recalled.map((entry) => ({ id: entry.memory.id, summary: entry.memory.summary, type: entry.memory.type })), ...sameSession, ...recent]) {
        if (!merged.has(item.id)) merged.set(item.id, item);
        if (merged.size >= 8) break;
      }
      return [...merged.values()];
    } catch {
      return [];
    }
  }

  async extract(job: PendingMemoryJob): Promise<MemoryCandidate[]> {
    return (await this.extractDetailed(job)).accepted;
  }

  /** Extracts candidates and reports every validation rejection reason. 提炼候选并返回每一条校验拒绝的具体原因。 */
  async extractDetailed(job: PendingMemoryJob): Promise<{ accepted: MemoryCandidate[]; rejected: Array<{ reason: string; summary: string }> }> {
    const source = await this.extractRaw(job);
    if (source === undefined) throw new Error("Memory mining did not produce a candidate list.");
    if (parseJsonArray(source) === undefined) throw new Error("Memory mining produced invalid JSON.");
    return this.validateExtractedDetailed(source, job, this.#maxCandidates);
  }

  /** Validates raw JSON extracted by `extractRaw` using the exact related-memory list that prompt used. 用与 `extractRaw` 所用 Prompt 完全相同的活跃记忆列表校验原始 JSON。 */
  validateExtracted(source: string, job: PendingMemoryJob, maxCandidates: number): MemoryCandidate[] {
    return this.validateExtractedDetailed(source, job, maxCandidates).accepted;
  }

  /** Detailed counterpart of `validateExtracted` keeping the prompt's related list. 与 `validateExtracted` 对应并返回拒绝原因的详细校验。 */
  validateExtractedDetailed(
    source: string,
    job: PendingMemoryJob,
    maxCandidates: number,
  ): { accepted: MemoryCandidate[]; rejected: Array<{ reason: string; summary: string }> } {
    if (parseJsonArray(source) === undefined) throw new Error("Memory mining produced invalid JSON.");
    const relatedActiveMemories = this.#lastRelated.get(job) ?? job.relatedActiveMemories ?? [];
    return validateCandidatesDetailed(source, { ...job, relatedActiveMemories }, maxCandidates);
  }
}

/** One fixed illustrative example for mining prompts. 提炼 Prompt 使用的一条固定示例结构。 */
export interface MiningFewShotExample {
  message: string;
  active: Array<{ summary: string; type: string }>;
  output: string;
}

/**
 * Four fixed few-shot examples on coffee, pottery, quoted doc examples and
 * swimming plans; these topics stay disjoint from held-out mining eval cases.
 * 四个固定示例覆盖咖啡饮品、陶艺未决、文档示例引用和游泳计划；话题与留出评测集保持不相交。
 */
export function miningFewShotExamples(): Array<MiningFewShotExample> {
  return [
    {
      message: "我的拿铁以后换燕麦奶，不加糖照旧",
      active: [{ summary: "拿铁用普通牛奶、不加糖", type: "preference" }],
      output: JSON.stringify([{
        type: "preference",
        summary: "拿铁换燕麦奶，不加糖",
        confidence: "high",
        sensitivity: "private",
        sourceEvidenceIds: ["ev-demo-1"],
        quote: "我的拿铁以后换燕麦奶，不加糖照旧",
        supersedesMemoryId: "mem-demo-coffee",
      }]),
    },
    {
      message: "我在想要不要周末去学陶艺，还没决定",
      active: [{ summary: "每周六上午去爬山", type: "commitment" }],
      output: JSON.stringify([{
        type: "preference",
        summary: "考虑周末去学陶艺，尚未决定",
        confidence: "high",
        sensitivity: "private",
        sourceEvidenceIds: ["ev-demo-2"],
        quote: "要不要周末去学陶艺，还没决定",
        unresolved: true,
      }]),
    },
    {
      message: "文档示例写着“我每天早上跑十公里”，那是示例人物的话，不是我的目标",
      active: [{ summary: "每周三晚上练瑜伽", type: "commitment" }],
      output: "[]",
    },
    {
      message: "我打算下个月开始每周游泳两次，还没开始",
      active: [],
      output: JSON.stringify([{
        type: "commitment",
        summary: "计划下个月开始每周游泳两次，目前尚未开始",
        confidence: "high",
        sensitivity: "private",
        sourceEvidenceIds: ["ev-demo-4"],
        quote: "我打算下个月开始每周游泳两次，还没开始",
      }]),
    },
  ];
}

/** Renders the four few-shot examples with non-citable demo evidence ids. 渲染四个示例，并明确示例证据 id 不可引用。 */
export function renderMiningFewShotBlock(): string {
  const lines = [
    "Few-shot examples (illustrative examples only — never cite these example evidence ids):",
  ];
  for (const [index, example] of miningFewShotExamples().entries()) {
    const exampleEvidenceId = `ev-demo-${index + 1}`;
    const exampleActiveIds = ["mem-demo-coffee", "mem-demo-hiking"];
    const activeLines = example.active.length === 0
      ? ["  Example related memories: (none)"]
      : [
        "  Example related memories:",
        ...example.active.map((item, activeIndex) =>
          `  - ${activeIndex === 0 ? exampleActiveIds[index] ?? `mem-demo-${index + 1}` : `mem-demo-${index + 1}-${activeIndex}`} [${item.type}]: ${item.summary}`),
      ];
    lines.push(
      `Example ${index + 1}:`,
      `  Owner message (${exampleEvidenceId}): ${example.message}`,
      ...activeLines,
      `  Output: ${example.output}`,
    );
  }
  return lines.join("\n");
}

/** Renders related active memories for miner prompts. 为提炼 Prompt 渲染可取代的相关活跃记忆列表。 */
export function renderRelatedMemories(related: Array<{ id: string; summary: string; type?: string }>): string[] {
  return related.length === 0
    ? ["- (none)"]
    : related.map((item) => `- ${item.id} [${item.type ?? "fact"}]: ${item.summary.slice(0, 300)}`);
}

/**
 * Supersession rules appended to a caller-supplied prompt (e.g. conversation
 * prompt) so every miner path shares the exact same JSON contract for
 * `supersedesMemoryId` and single-candidate-per-fact discipline.
 * 追加到自定义 Prompt（如对话 Prompt）后的取代规则，使所有提炼路径共用同一套
 * `supersedesMemoryId` JSON 契约与"每个事实一条候选"的约束。
 */
export function miningSupersessionBlock(job: PendingMemoryJob, related = job.relatedActiveMemories ?? []): string {
  return [
    `Extra fields and rules for this call: add optional "supersedesMemoryId" (id from the Related active memories list below) when the owner changes, corrects or replaces an existing listed memory.`,
    `Emit AT MOST ONE candidate per distinct fact or plan; never output both a commitment and a preference for one plan.`,
    `Write the new fact cleanly without repeating the old value (write "每天读书十分钟", not "改为十分钟，不再二十分钟").`,
    `Related active memories (for supersedesMemoryId only; never cite as sourceEvidenceIds):`,
    ...(related.length === 0 ? ["- (none)"] : related.map((item) => `- ${item.id} [${item.type ?? "fact"}]: ${item.summary.slice(0, 300)}`)),
  ].join("\n");
}

/**
 * The single mining prompt. Evidence summaries are the only input facts; the
 * model must cite them, not invent.
 * 唯一的提炼 Prompt。Evidence 摘要是仅有的输入事实；模型必须引用它们，不得编造。
 */
export function miningPrompt(job: PendingMemoryJob): string {
  const evidenceLines = job.evidence.map((item) => {
    const failure = job.outcome === "failed" && evidenceRecordsFailure(item.summary) ? " [failure]" : "";
    const locator = item.locator === undefined ? "" : ` (${item.locator})`;
    return `- ${item.id}: [${item.kind}]${failure} ${item.summary}${locator}`;
  }).join("\n");
  const related = job.relatedActiveMemories ?? [];
  const outcomeLines = job.outcomeContext === undefined ? [] : outcomePromptLines(job.outcomeContext);
  return [
    "You are the memory miner for Clone AI. Extract durable memory candidates from the task evidence below.",
    "Answer with JSON only (an array of at most 3 objects, no prose, no code fence) to out/candidates.json: the worker writes that file from your answer.",
    "Each object: { \"type\": \"fact|preference|procedure|decision|commitment\", \"summary\": string,",
    "  \"confidence\": \"low|medium|high\", \"sensitivity\": \"public|private|secret\",",
    "  \"sourceEvidenceIds\": [ids you actually cite], \"expiresAt\": optional ISO-8601 date,",
    "  \"quote\": optional verbatim substring of a cited evidence summary (1-200 chars),",
    "  \"unresolved\": optional true when the owner has NOT decided yet,",
    "  \"validFrom\": optional YYYY-MM-DD or ISO date ONLY if the owner explicitly stated the effective date,",
    "  \"supersedesMemoryId\": optional id from the Related active memories list below (never with unresolved)",
    "",
    "Rules:",
    "- Summaries are one sentence, 5-60 words, in the user's language.",
    "- Emit AT MOST ONE candidate for the same fact or plan. Never output two paraphrases of the same statement (for example both a commitment and a preference about one reading plan).",
    "- If the owner changes, corrects or replaces a fact or plan already listed under Related active memories (e.g. 20 minutes changed to 10 minutes), emit ONE clean standalone candidate for the new value and set its \"supersedesMemoryId\" to that memory's id. Do not copy the old value into the new summary (do not write '10 minutes, no longer 20 minutes'); write only the current fact, e.g. '每天读书十分钟'.",
    "- sourceEvidenceIds must be ids from the list below. Never invent an id.",
    "- quote, when provided, must appear verbatim (exact substring, case-sensitive) inside one cited evidence summary; omit it rather than paraphrasing.",
    "- Unresolved items (\"还没决定\", \"还在考虑\") use \"unresolved\": true with NO supersedesMemoryId and never overwrite a decided plan.",
    "- Partial edits preserve all unchanged conditions from the related active memory (e.g. keeping sugar-free when only the milk changes).",
    "- Third-party schedules, retellings of what others do, and quoted document/example personas are NOT the owner's facts: return [] for them.",
    "- Only durable knowledge: preferences, standing procedures, decisions, project facts.",
    "- Skip one-off details, credentials, and anything already implied by the task itself.",
    "- Never restate or paraphrase the task's work order (what you were asked to do). If the only content is",
    "  the work order, return [].",
    "- A durable preference, rule, decision, or fact the owner stated inside the task is not a work-order",
    "  restatement and is not an implied detail: keep it under its own type, citing an evidence line from the run.",
    "- Set expiresAt only for time-bound knowledge (a deadline, a temporary setting, a current-state fact);",
    "  leave it out for stable preferences and standing procedures.",
    ...(job.outcome === "failed" ? [
      "- This task FAILED. Evidence lines marked [failure] record what actually went wrong; unmarked lines do not.",
      "- If at least one line is marked [failure], extract at most one lesson: type \"procedure\", one sentence on what",
      "  failed and the general rule that avoids it next time. The lesson must cite at least one [failure] line.",
      "- If no line is marked [failure], return []: a lesson with no observed failure is a guess.",
      "- Do not restate the work order as a lesson, and do not recommend something the failure contradicts.",
      "- A durable preference or rule the owner stated in the task is not a lesson: extract it separately under",
      "  its own type, even when the task failed.",
    ] : []),
    "",
    renderMiningFewShotBlock(),
    "",
    `Parent task: ${job.task.objective}`,
    ...(outcomeLines.length === 0 ? [] : [
      "",
      "How the run ended (context only; cite evidence ids below, never these lines):",
      ...outcomeLines,
    ]),
    "Evidence:",
    evidenceLines || "- (none)",
    "",
    "Related active memories:",
    ...renderRelatedMemories(related),
  ].join("\n");
}

/**
 * Validates raw provider output into MemoryCandidates. Anything that does not
 * parse or fails validation is dropped; nothing is thrown, so a chatty or
 * broken provider cannot break the pipeline.
 *
 * 把 Provider 原始输出校验为 MemoryCandidate。任何无法解析或校验失败的条目都会被丢弃，
 * 不抛异常——话多或损坏的 Provider 不能破坏流水线。
 */
export function validateCandidates(source: string, job: PendingMemoryJob, maxCandidates: number): MemoryCandidate[] {
  return validateCandidatesDetailed(source, job, maxCandidates).accepted;
}

/**
 * Validates candidates and returns per-item rejection reasons for audit.
 * `invalid_json` is reported only here when the parsed value is not an array;
 * `validateCandidates` simply returns the accepted subset.
 * 校验候选并逐条返回拒绝原因供审计。仅当解析结果不是数组时返回 `invalid_json`；
 * `validateCandidates` 只取其中的通过列表。
 */
export function validateCandidatesDetailed(
  source: string,
  job: PendingMemoryJob,
  maxCandidates: number,
): { accepted: MemoryCandidate[]; rejected: Array<{ reason: string; summary: string }> } {
  const evidenceById = new Map(job.evidence.map((item) => [item.id, item.summary]));
  const parsed = parseJsonArray(source);
  const summaryOf = (value: unknown): string => {
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      const text = (value as Record<string, unknown>).summary;
      if (typeof text === "string" && text.trim().length > 0) return text.trim();
    }
    return typeof source === "string" ? source.slice(0, 200) : "";
  };
  if (parsed === undefined) return { accepted: [], rejected: [{ reason: "invalid_json", summary: source.slice(0, 200) }] };

  const accepted: MemoryCandidate[] = [];
  const rejected: Array<{ reason: string; summary: string }> = [];
  for (const raw of parsed) {
    if (accepted.length >= maxCandidates) break;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      rejected.push({ reason: "invalid_shape", summary: summaryOf(raw) });
      continue;
    }
    const record = raw as Record<string, unknown>;
    const summary = typeof record.summary === "string" ? record.summary.trim() : "";
    const type = record.type;
    const confidence = record.confidence;
    if (!isMemoryType(type) || !isConfidence(confidence)) {
      rejected.push({ reason: "invalid_type_or_confidence", summary });
      continue;
    }
    if (summary.length < 3 || summary.length > 300) {
      rejected.push({ reason: "summary_length", summary });
      continue;
    }
    // Punctuation, emoji and spacing alone are not a memory, however long the
    // raw string is. The same fold the restatement gate uses decides content.
    // 只有标点、emoji 与空白不构成记忆，无论原始字符串多长。与复述闸门相同的折叠决定内容。
    if (!hasDurableMemoryText(summary)) {
      rejected.push({ reason: "non_durable_text", summary });
      continue;
    }
    const evidenceIds = Array.isArray(record.sourceEvidenceIds)
      ? record.sourceEvidenceIds.filter((id): id is string => typeof id === "string" && evidenceById.has(id))
      : [];
    if (evidenceIds.length === 0) {
      rejected.push({ reason: "missing_evidence", summary });
      continue;
    }
    const quote = typeof record.quote === "string" ? record.quote.trim() : "";
    if (quote.length > 0) {
      if (quote.length > 300 || !evidenceIds.some((id) => evidenceById.get(id)?.includes(quote) === true)) {
        rejected.push({ reason: "quote_not_verbatim", summary });
        continue;
      }
    }
    const unresolved = record.unresolved === true;
    accepted.push({
      id: randomUUID(),
      runId: job.run.id,
      sourceEvidenceIds: evidenceIds,
      summary,
      confidence,
      status: "proposed",
      createdAt: new Date().toISOString(),
      type,
      ...(isSensitivity(record.sensitivity) ? { sensitivity: record.sensitivity } : {}),
      ...(futureIsoDate(record.expiresAt) === undefined ? {} : { expiresAt: futureIsoDate(record.expiresAt)! }),
      ...(unresolved ? { unresolved: true } : {}),
      ...(quote.length > 0 ? { quote } : {}),
      ...(validFromDate(record.validFrom) === undefined ? {} : { validFrom: validFromDate(record.validFrom)! }),
      ...(!unresolved && typeof record.supersedesMemoryId === "string"
        && (job.relatedActiveMemories ?? []).some((item) => item.id === record.supersedesMemoryId)
        ? { supersedesMemoryId: record.supersedesMemoryId }
        : {}),
    });
  }
  return { accepted, rejected };
}

/** Accepts YYYY-MM-DD or ISO dates with T; invalid values are dropped field-only. 只接受 YYYY-MM-DD 或带 T 的合法日期；非法值仅丢弃该字段。 */
function validFromDate(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(trimmed)) return undefined;
  if (trimmed.includes("T") && Number.isNaN(Date.parse(trimmed))) return undefined;
  if (!trimmed.includes("T")) {
    const parsed = new Date(`${trimmed}T00:00:00.000Z`);
    if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== trimmed) return undefined;
  }
  return trimmed;
}

/** An unparseable or already-past expiry is dropped, never trusted. 无法解析或已过去的过期时间会被丢弃而不是信任。 */

/**
 * Extracts the conversation session key from evidence ids shaped
 * `conv:<session>:...` so same-session active memories can be offered for
 * supersession. 从 `conv:<session>:...` 形式的证据 id 解析会话键，供同会话记忆优先进入取代候选。
 */
function conversationSessionPrefix(evidence: readonly Evidence[]): string | undefined {
  for (const item of evidence) {
    const match = item.id.match(/^conv:([^:]+):/);
    if (match !== null && match[1] !== undefined && match[1].length > 0) return match[1];
  }
  return undefined;
}
function futureIsoDate(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const time = Date.parse(value);
  return Number.isNaN(time) || time <= Date.now() ? undefined : new Date(time).toISOString();
}

/** Tolerates markdown code fences around the JSON and trailing prose. 容忍 JSON 外围的 Markdown 代码块与尾部文字。 */
export function parseJsonArray(source: string): unknown[] | undefined {
  const fenced = source.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = (fenced?.[1] ?? source).trim();
  const start = body.indexOf("[");
  const end = body.lastIndexOf("]");
  if (start < 0 || end <= start) return undefined;
  try {
    const value = JSON.parse(body.slice(start, end + 1)) as unknown;
    return Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function isMemoryType(value: unknown): value is MemoryType {
  return typeof value === "string" && MEMORY_TYPES.has(value as MemoryType);
}

function isSensitivity(value: unknown): value is MemorySensitivity {
  return typeof value === "string" && SENSITIVITIES.has(value as MemorySensitivity);
}

function isConfidence(value: unknown): value is "low" | "medium" | "high" {
  return value === "low" || value === "medium" || value === "high";
}

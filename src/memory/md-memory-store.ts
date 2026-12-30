/**
 * Memory storage: SQLite keeps the metadata and the bigram search index;
 * Markdown files keep the human-readable content. The user edits .md files
 * directly; syncFromFiles() folds those edits back into the index.
 *
 * 记忆存储：SQLite 保存元数据与大字符组（bigram）检索索引；Markdown 文件保存人可读
 * 的正文。用户直接编辑 .md 文件；syncFromFiles() 把这些编辑同步回索引。
 *
 * Why not FTS5 for Chinese: the trigram tokenizer needs three characters, so
 * two-character words (风险, 发布) never match. A plain bigram term table is
 * predictable, testable, and works for both CJK and Latin text.
 * 为什么不用 FTS5 处理中文：trigram 分词器最少需要三个字符，两个字的中文词（风险、
 * 发布）永远匹配不上。普通 bigram 词表可预测、可测试，且同时覆盖中日韩与拉丁文本。
 *
 * Governance philosophy: the journal is the truth; this SQLite index is a
 * rebuildable projection of the committed memory, and each .md file is the
 * content layer the owner may edit by hand.
 * 治理哲学：Journal 是真相；这个 SQLite 索引是已提交记忆的可重建投影；每个 .md 文件
 * 是所有者可以手改的内容层。
 */
import { mkdir, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expandInflectionAndSpellingTerms, recoverUnknownTermSpellings } from "./recall-variants.ts";
import { getDefaultSemanticReranker, type SemanticReranker } from "./local-semantic-reranker.ts";

import type { MemorySensitivity, MemoryType } from "../core/contracts.ts";
import type { JournalStore } from "../core/journal.ts";
import { MEMORY_VERSIONS_SCHEMA, consumeVersion, consumeVersionOfSequence, migrateVersionColumns, recordVersion, undoVersionOf, versionsOf, type MemoryVersion } from "./memory-versions.ts";

export type MemoryStatus = "active" | "archived";
export type MemoryConfidence = "low" | "medium" | "high";

export interface MemoryEntry {
  id: string;
  type: MemoryType;
  status: MemoryStatus;
  confidence: MemoryConfidence;
  sensitivity: MemorySensitivity;
  sourceRunId?: string;
  sourceEvidenceIds: string[];
  /** Who made this statement (the speaker whose fact/preference it is), when known. 这条陈述的说话人/归属方（若已知）。 */
  speaker?: string;
  /** One-line summary; also the first line of the .md file. 一句话摘要，也是 .md 文件首行。 */
  summary: string;
  /** Full human-readable content. 完整的人可读正文。 */
  content: string;
  createdAt: string;
  updatedAt: string;
  expiresAt?: string;
  /**
   * Start of validity in the world (ISO timestamp or `YYYY-MM-DD`). Distinct
   * from `createdAt`, which records when the statement was spoken.
   * 在世界中生效的起点（ISO 时间戳或 `YYYY-MM-DD`）。区别于记录原话陈述时间的 `createdAt`。
   */
  validFrom?: string;
  /**
   * When the system learned/recorded this fact (ISO). Preserved across
   * `prepareUpdate` edits of other fields; falls back to `updatedAt` on read
   * for legacy rows where SQLite `recorded_at` is NULL.
   * 系统获知/记录该事实的时间（ISO）。`prepareUpdate` 修改其他字段时保持原值不变；
   * 旧数据行 SQLite `recorded_at` 为 NULL 时读取回退到 `updatedAt`。
   */
  recordedAt?: string;
  /** Id of the newer memory that replaced this one; persisted in SQLite. 取代本条的新记忆 id；持久化在 SQLite 中。 */
  supersededBy?: string;
  /** True when the matter is not yet decided and must not supersede formal entries. 事情尚未决定；为真时不允许覆盖正式条目。 */
  unresolved?: boolean;
  accessCount: number;
  lastAccessedAt?: string;
}

export interface MemoryCommitInput {
  summary: string;
  content?: string;
  type: MemoryType;
  confidence: MemoryConfidence;
  sensitivity?: MemorySensitivity;
  sourceRunId?: string;
  sourceEvidenceIds?: string[];
  speaker?: string;
  /**
   * Optional externally generated, self-contained facts used only as semantic
   * retrieval keys. They are stored in a rebuildable sidecar and never become
   * returned memory content. Supplying keys replaces that memory's old keys;
   * rewriting the memory without keys clears them.
   *
   * 可选的外部生成自包含事实，仅用作语义检索键。它们保存在可重建旁路中，绝不会成为
   * 返回的记忆正文。提供新键会替换该记忆的旧键；重写记忆但不提供键则清空旧键。
   */
  semanticFactKeys?: string[];
  expiresAt?: string;
  validFrom?: string;
  recordedAt?: string;
  unresolved?: boolean;
  /**
   * When the remembered thing actually happened, e.g. the date of the
   * conversation it came from. Defaults to commit time. Recall's recency
   * signal reads this field: a memory mined today about last month must not
   * outrank one mined today about yesterday.
   * 被记住的事情实际发生的时间，例如它来源的那次对话的日期。默认为提交时间。召回的
   * 新鲜度信号读取此字段：今天从上月对话里挖出的记忆，不该压过今天从昨天对话里挖出的。
   */
  occurredAt?: string;
}

export type MemoryUpdate = Partial<Pick<MemoryEntry, "summary" | "content" | "type" | "confidence" | "sensitivity" | "expiresAt" | "status" | "validFrom" | "supersededBy" | "unresolved" | "speaker">>;

export interface MemoryRecallMatch {
  entry: MemoryEntry;
  score: number;
  matchedTerms: string[];
}

const DEFAULT_SENSITIVITY: MemorySensitivity = "private";
const RECALL_ALIASES: readonly (readonly string[])[] = [
  ["周报", "每周汇报", "工作汇报"],
  ["会议", "开会"],
  ["截止时间", "到期时间"],
];

/**
 * Splits mixed CJK/Latin text into search terms: Latin words as-is, CJK runs
 * into sliding bigrams. Two-character words like 风险 must match, so trigram
 * tokenizers are out.
 *
 * 把中日韩/拉丁混合文本切成检索词：拉丁单词原样，中日韩连续段切成滑动 bigram。
 * 两个字的中文词（风险）必须能命中，因此 trigram 分词器不可用。
 */
export function tokenize(text: string): string[] {
  const tokens = new Set<string>();
  // Strip English possessive "'s" / "’s" before splitting so possessive markers
  // never become a standalone token `'s'` in queries or indexes (CJK untouched).
  // 分词前剥掉英文所有格 `'s`/`’s`，避免所有格标记变成独立的 `'s'` 词项污染索引与查询（不影响中文）。
  text = text.replace(/['’]s\b/giu, " ");
  const cjkRuns = text.match(/[\u3400-\u9fff]+/g) ?? [];
  for (const run of cjkRuns) {
    if (run.length === 1) tokens.add(run);
    for (let i = 0; i < run.length - 1; i += 1) tokens.add(run.slice(i, i + 2));
  }
  const latin = text.toLocaleLowerCase().split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length >= 2 && /[a-z0-9]/.test(word));
  for (const word of latin) tokens.add(word);
  return [...tokens];
}

function expandedRecallTerms(query: string, direct: ReadonlySet<string>): string[] {
  const terms = new Set<string>();
  for (const group of RECALL_ALIASES) {
    if (!group.some((phrase) => query.includes(phrase))) continue;
    for (const phrase of group) {
      for (const term of tokenize(phrase)) if (!direct.has(term)) terms.add(term);
    }
  }
  for (const term of direct) {
    for (const variant of englishMorphVariants(term)) {
      if (!direct.has(variant)) terms.add(variant);
    }
  }
  return [...terms].slice(0, 192);
}

/**
 * Whether a term carries topic content (not an English or CJK function word).
 * 一个词是否承载主题实义（非英文或中文虚词）。
 */
function isSubstantiveTerm(term: string): boolean {
  return !LATIN_STOPWORDS.has(term) && !CJK_FUNCTION_WORDS.has(term);
}

/**
 * Soft rank bonus when a memory's speaker is explicitly named in the query.
 * Raised from 0.2 to 0.35: a vocative mention from another speaker should not
 * outrank the named speaker's own statement; with the content-coverage weight
 * below, full-protocol LoCoMo keeps recallAll@6 flat while cat-5 trap@4 drops
 * from 42.83% to 29.82%. 查询明确点名说话人时加的软排序分：由 0.2 提到 0.35 —
 * 另一位说话人的呼唤式提及不应压过被点名者亲口陈述；配合下方内容覆盖率权重，
 * 标准协议 LoCoMo 的 recallAll@6 持平，cat-5 trap@4 从 42.83% 降到 29.82%。
 */
export const SPEAKER_MATCH_BOOST = 0.35;

/**
 * Whether the query names the given speaker as a whole word (Latin) or contiguous
 * phrase (CJK). Never penalises non-matching speakers. 查询是否以完整词（拉丁）或连续子串（中文）点到了该说话人；不扣任何不匹配者的分。
 */
export function speakerMatchesQuery(speaker: string | undefined, query: string): boolean {
  if (speaker === undefined) return false;
  const name = speaker.trim();
  if (name.length < 2 || name === "owner") return false;
  if (/[\u3400-\u9fff]/.test(name)) return query.includes(name);
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (/^\w+$/.test(name)) return new RegExp("\\b" + escaped + "\\b", "i").test(query);
  const lowerQuery = query.toLowerCase();
  const lowerName = name.toLowerCase();
  const idx = lowerQuery.indexOf(lowerName);
  return idx >= 0;
}

/**
 * Light English inflection variants (`beers` -> `beer`, `playing` -> `play` is
 * intentionally avoided: we only strip plural `-s` / `-ies`, which never change
 * part of speech and rarely collide). Counted as expanded terms at half weight
 * so an exact word match always outranks an inflected one.
 * 轻量英文词形变体（`beers` -> `beer`；刻意不做 `-ing` 词干化，避免把 `meeting`
 * 削成 `meet` 造成跨词性误配）。只剥复数词尾，按半权重计入扩展命中。
 */
function englishMorphVariants(term: string): string[] {
  if (!/^[a-z]{3,}$/.test(term) || LATIN_STOPWORDS.has(term)) return [];
  const variants = new Set<string>();
  if (term.endsWith("ies") && term.length > 4) variants.add(`${term.slice(0, -3)}y`);
  else if (term.endsWith("s") && !term.endsWith("ss") && !term.endsWith("us")) variants.add(term.slice(0, -1));
  else variants.add(`${term}s`);
  return [...variants].filter((value) => value.length >= 3);
}

/** A memory admitted on cosine alone (no bigram ratio) still needs this much. 只靠余弦（没有 bigram 比例）进入结果的记忆，仍需达到这个值。 */
export const COSINE_ONLY_FLOOR = 0.45;
/** The match floor applied to preference memories instead of the product default. 偏好记忆使用、替代产品默认值的命中下限。 */
export const PREFERENCE_MIN_RATIO = 0.08;

/**
 * Latin function words carry no retrieval signal, and a single shared "the"
 * used to be enough to admit an unrelated memory (1 of 5 terms = the 0.2 floor).
 * English LongMemEval questions made that visible. Chinese bigrams need no list:
 * a two-character function word is already rare enough to be informative.
 * 拉丁虚词不携带检索信号，而共享一个 "the" 过去就足以让无关记忆通过（5 个词命中 1 个即达到
 * 0.2 下限）。LongMemEval 的英文问题让这一点暴露出来。中文 bigram 不需要词表：二字的虚词本身
 * 已足够罕见，仍具信息量。
 */
/**
 * Chinese function bigrams. The Latin list exists because a shared "the" was
 * enough to admit an unrelated memory; the same is true of 必须, 应该 and 时候,
 * which appear in almost any sentence. Excluding them from the "substantive"
 * gate is what lets the preference floor be lowered without turning common
 * phrasing into matches.
 * 中文虚词 bigram。拉丁词表的存在是因为共享一个 "the" 就足以放进无关记忆；必须、应该、时候同理，
 * 它们几乎出现在任何句子里。把它们排除在"实词"判定之外，正是让偏好下限可以调低、而不会把常见措辞变成
 * 匹配的前提。
 */
const CJK_FUNCTION_WORDS = new Set([
  "我们", "你们", "他们", "这个", "那个", "已经", "因为", "所以", "但是", "如果",
  "就是", "不是", "没有", "必须", "需要", "可以", "应该", "什么", "怎么", "为什",
  "时候", "现在", "今天", "明天", "一个", "一些", "自己",
]);

const LATIN_STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "been", "but", "by", "can", "did", "do", "does", "for",
  "from", "had", "has", "have", "he", "her", "his", "how", "i", "if", "in", "is", "it", "its", "me",
  "my", "of", "on", "or", "our", "she", "so", "that", "the", "their", "them", "then", "there", "these",
  "they", "this", "to", "was", "we", "were", "what", "when", "where", "which", "who", "why", "will",
  "with", "would", "you", "your",
]);

export interface MemoryStoreOptions {
  dataDirectory: string;
  /** Name of the index database file. 索引数据库文件名。 */
  databaseFile?: string;
  /** Name of the markdown content directory. Markdown 正文目录名。 */
  contentDirectory?: string;
  /**
   * Optional two-stage local semantic reranker. When present and the eligible
   * library holds enough memories, recall unions dense top candidates with the
   * lexical top candidates, reranks them with a cross-encoder, and applies a
   * speaker-attribution penalty to unrelated speakers. Absent means the
   * deterministic lexical path only.
   *
   * 可选的两阶段本地语义重排器。提供且合格记忆库足够大时，召回把向量候选与
   * 词法高位候选合并，经交叉编码器重排，并对无关说话人施加归属惩罚。不提供时
   * 只走确定性词法路径。
   */
  semanticReranker?: SemanticReranker;
}

/** Below this library size the lexical path is cheaper and equally precise. 记忆库小于此规模时，词法路径更省且同样精确。 */
export const SEMANTIC_MIN_MEMORIES = 32;
/** Dense bi-encoder candidates entering the cross-encoder stage. 进入交叉编码器阶段的向量召回候选上限。 */
export const SEMANTIC_DENSE_TOP = 100;
/** Production lexical candidates unioned with the dense pool. 与向量候选池合并的生产词法候选上限。 */
export const SEMANTIC_LEXICAL_TOP = 16;
/** Context-window keys entering dense union and cross-encoder rescoring. 进入向量并集与交叉编码器重评分的上下文窗口键上限。 */
export const SEMANTIC_CONTEXT_TOP = 20;
/** Neighbour radius on each side of a turn in a contextual key. 上下文键中中心 turn 每侧的相邻 turn 半径。 */
export const SEMANTIC_CONTEXT_WINDOW_RADIUS = 2;
/** Discount applied to a context-window cross-encoder score before max with raw text. 上下文窗口交叉编码器分数与原文取最大值前施加的折减。 */
export const SEMANTIC_CONTEXT_CE_OFFSET = 0;
/** Derived fact keys selected by dense similarity before cross-encoder scoring. 交叉编码器评分前按向量相似度选出的事实键上限。 */
export const SEMANTIC_FACT_TOP = 30;
/** Cross-encoder score adjustment for derived fact keys before max with raw and context scores. 派生事实键交叉编码器分数与原文/上下文取最大值前的调整量。 */
export const SEMANTIC_FACT_CE_OFFSET = -0.5;
/** Weight of the best fact-key dense cosine already computed during candidate discovery. 候选发现阶段已计算的最佳事实键余弦相似度权重。 */
export const SEMANTIC_FACT_DENSE_WEIGHT = 2.5;
/** Maximum derived fact keys retained for one memory at ingestion. 单条记忆摄取时保留的派生事实键上限。 */
export const SEMANTIC_MAX_FACT_KEYS = 64;
/**
 * Cross-encoder logit penalty for a memory spoken by someone other than the named
 * speaker. It is a soft penalty: a sufficiently stronger third-party memory can
 * still surface, while the named person's own statements win close calls.
 *
 * 当记忆不是被查询点名的人所说时，对交叉编码器 logit 施加的惩罚。它是软惩罚：
 * 足够强的第三方记忆仍可浮现，但接近时分由被点名者亲口陈述胜出。
 */
export const SEMANTIC_SPEAKER_MISMATCH_PENALTY = 16;

export class MdMemoryStore {
  readonly #directory: string;
  readonly #contentDirectory: string;
  readonly #db: DatabaseSync;
  readonly #semanticReranker?: SemanticReranker;
  #semanticRevision = 0;
  #semanticCache?: { key: string; revision: number; matches: MemoryRecallMatch[] };
  #semanticIndexCache?: {
    revision: number;
    includeSecret: boolean;
    ids: string[];
    rawVectors: Map<string, Float32Array>;
    contextVectors?: Map<string, Float32Array>;
    factVectors?: Map<string, Map<string, Float32Array>>;
    factTexts?: Map<string, Map<string, string>>;
    rawTexts: Map<string, string>;
    contextTexts: Map<string, string>;
  };

  constructor(options: MemoryStoreOptions) {
    this.#directory = resolve(options.dataDirectory);
    this.#contentDirectory = join(this.#directory, options.contentDirectory ?? "memory");
    const databasePath = join(this.#directory, options.databaseFile ?? "memory-index.db");
    this.#semanticReranker = options.semanticReranker;
    this.#db = new DatabaseSync(databasePath);
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        status TEXT NOT NULL,
        confidence TEXT NOT NULL,
        sensitivity TEXT NOT NULL,
        source_run_id TEXT,
        source_evidence_ids TEXT NOT NULL,
        summary TEXT NOT NULL,
        content TEXT NOT NULL,
        content_path TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        expires_at TEXT,
        valid_from TEXT,
        recorded_at TEXT,
        superseded_by TEXT,
        unresolved INTEGER NOT NULL DEFAULT 0,
        speaker TEXT,
        access_count INTEGER NOT NULL DEFAULT 0,
        last_accessed_at TEXT
      );
      CREATE TABLE IF NOT EXISTS memory_terms (
        memory_id TEXT NOT NULL,
        term TEXT NOT NULL,
        PRIMARY KEY (memory_id, term)
      );
      CREATE INDEX IF NOT EXISTS idx_terms ON memory_terms (term);
      -- Sparse lexical vector per memory: term -> local weight, used for cosine.
      -- Term rows answer "which memories contain this token" quickly; without the
      -- weight an IDF-blind hit counts as much as a distinctive one.
      -- 每条记忆的稀疏词法向量：term -> 局部权重，用于余弦相似度。term 行快速回答
      -- "哪些记忆包含这个词"；没有权重时，一个毫无区分度的命中会与一个特征词等值。
      CREATE TABLE IF NOT EXISTS memory_term_weights (
        memory_id TEXT NOT NULL,
        term TEXT NOT NULL,
        weight REAL NOT NULL,
        PRIMARY KEY (memory_id, term)
      );
      CREATE INDEX IF NOT EXISTS idx_term_weights ON memory_term_weights (term);
      CREATE INDEX IF NOT EXISTS idx_memories_status ON memories (status);
      CREATE TABLE IF NOT EXISTS memory_mutations (
        id TEXT PRIMARY KEY,
        entry TEXT NOT NULL
      );
      -- Rebuildable dense vectors beside the lexical index. Vector rows are a
      -- cache keyed by the memory text hash; changing a memory invalidates its
      -- row without touching any governed state.
      -- 与词法索引并列的可重建向量。向量行是以记忆文本哈希为键的缓存；记忆
      -- 变化只会使对应缓存失效，不影响任何受治理状态。
      CREATE TABLE IF NOT EXISTS memory_semantic_vectors (
        memory_id TEXT PRIMARY KEY,
        model TEXT NOT NULL,
        dim INTEGER NOT NULL,
        text_hash TEXT NOT NULL,
        vector BLOB NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_semantic_model ON memory_semantic_vectors (model);
      -- Contextual index keys (previous | current | next) map back to the center
      -- memory only; they never enlarge returned context. 上下文索引键（前一条 | 当前 | 后一条）
      -- 只映射回中心记忆，绝不扩大返回上下文。
      CREATE TABLE IF NOT EXISTS memory_semantic_context_vectors (
        memory_id TEXT PRIMARY KEY,
        model TEXT NOT NULL,
        dim INTEGER NOT NULL,
        text_hash TEXT NOT NULL,
        vector BLOB NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_semantic_context_model ON memory_semantic_context_vectors (model);
      -- Derived fact keys and their vectors are a rebuildable sidecar. Keys
      -- map back to the source memory and never enter the returned content.
      -- 派生事实键及其向量是可重建旁路；键只回溯来源记忆，绝不进入返回正文。
      CREATE TABLE IF NOT EXISTS memory_semantic_fact_keys (
        memory_id TEXT NOT NULL,
        fact_hash TEXT NOT NULL,
        fact_text TEXT NOT NULL,
        PRIMARY KEY (memory_id, fact_hash)
      );
      CREATE INDEX IF NOT EXISTS idx_semantic_fact_keys_memory ON memory_semantic_fact_keys (memory_id);
      CREATE TABLE IF NOT EXISTS memory_semantic_fact_vectors (
        memory_id TEXT NOT NULL,
        fact_hash TEXT NOT NULL,
        model TEXT NOT NULL,
        dim INTEGER NOT NULL,
        vector BLOB NOT NULL,
        PRIMARY KEY (memory_id, fact_hash)
      );
      CREATE INDEX IF NOT EXISTS idx_semantic_fact_vectors_model ON memory_semantic_fact_vectors (model);
      ${MEMORY_VERSIONS_SCHEMA}
    `);
    migrateVersionColumns(this.#db);
    migrateTemporalColumns(this.#db);
  }

  async close(): Promise<void> {
    this.#db.close();
  }

  /**
   * Where the .md files live. The owner is meant to open this folder, so the
   * path is part of the store's public surface rather than a private detail.
   * .md 文件所在目录。所有者本就应该能打开这个文件夹，因此路径属于 Store 的公开接口，
   * 而不是私有细节。
   */
  get contentDirectory(): string {
    return this.#contentDirectory;
  }

  get governanceLockPath(): string {
    return join(this.#directory, "memory-governance-lock");
  }

  /** Commits a memory: SQLite row + term index + .md file. 提交一条记忆：写 SQLite、词表与 .md 文件。 */
  async commit(input: MemoryCommitInput): Promise<MemoryEntry> {
    const entry = this.prepareCommit(input);
    await this.writeEntry(entry, undefined, undefined, input.semanticFactKeys);
    return entry;
  }

  /**
   * Replaces the rebuildable derived-fact sidecar for an existing memory
   * without rewriting its governed content. Callers use this after an async
   * ingestion step produces facts; an empty list clears the sidecar.
   *
   * 在不重写受治理正文的情况下替换既有记忆的可重建派生事实旁路。调用方在异步摄取
   * 生成事实后使用；空列表会清空旁路。
   */
  async replaceSemanticFactKeys(memoryId: string, keys: readonly string[]): Promise<void> {
    const existing = this.#db.prepare("SELECT id FROM memories WHERE id = ?").get(memoryId);
    if (existing === undefined) throw new Error(`Memory ${memoryId} does not exist.`);
    const normalized = normalizeSemanticFactKeys(keys);
    this.#db.exec("BEGIN");
    try {
      this.#db.prepare("DELETE FROM memory_semantic_fact_keys WHERE memory_id = ?").run(memoryId);
      this.#db.prepare("DELETE FROM memory_semantic_fact_vectors WHERE memory_id = ?").run(memoryId);
      const insert = this.#db.prepare("INSERT OR REPLACE INTO memory_semantic_fact_keys (memory_id, fact_hash, fact_text) VALUES (?, ?, ?)");
      for (const factText of normalized) {
        insert.run(memoryId, createHash("sha256").update(factText).digest("hex"), factText);
      }
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
    this.#semanticRevision += 1;
    this.#semanticCache = undefined;
  }

  prepareCommit(input: MemoryCommitInput): MemoryEntry {
    const summary = input.summary.trim();
    if (summary.length < 3) throw new Error("A memory needs at least three characters.");
    const now = new Date().toISOString();
    const entry: MemoryEntry = {
      id: `mem-${randomUUID().slice(0, 12)}`,
      type: input.type,
      status: "active",
      confidence: input.confidence,
      sensitivity: input.sensitivity ?? DEFAULT_SENSITIVITY,
      ...(input.sourceRunId === undefined ? {} : { sourceRunId: input.sourceRunId }),
      sourceEvidenceIds: input.sourceEvidenceIds ?? [],
      ...(input.speaker !== undefined && input.speaker.trim().length > 0 ? { speaker: input.speaker.trim().slice(0, 80) } : {}),
      summary,
      content: input.content?.trim() || summary,
      // createdAt is when the thing happened, not when we wrote it down.
      // createdAt 是事情发生的时间，不是我们把它写下的时间。
      createdAt: input.occurredAt ?? now,
      updatedAt: now,
      ...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
      ...(input.validFrom === undefined ? {} : { validFrom: input.validFrom }),
      recordedAt: input.recordedAt ?? now,
      ...(input.unresolved === true ? { unresolved: true } : {}),
      accessCount: 0,
    };
    return entry;
  }

  async prepareUpdate(id: string, update: MemoryUpdate): Promise<MemoryEntry> {
    const entry = await this.requireEntry(id);
    const summary = update.summary?.trim() ?? entry.summary;
    if (summary.length < 3) throw new Error("A memory needs at least three characters.");
    const next: MemoryEntry = {
      ...entry,
      ...(update.summary === undefined ? {} : { summary }),
      content: update.content === undefined ? (entry.content.trim() || summary) : (update.content.trim() || summary),
      ...(update.type === undefined ? {} : { type: update.type }),
      ...(update.confidence === undefined ? {} : { confidence: update.confidence }),
      ...(update.sensitivity === undefined ? {} : { sensitivity: update.sensitivity }),
      ...(update.expiresAt === undefined ? {} : { expiresAt: update.expiresAt }),
      ...(update.status === undefined ? {} : { status: update.status }),
      ...("validFrom" in update ? { validFrom: update.validFrom } : {}),
      ...("supersededBy" in update ? { supersededBy: update.supersededBy } : {}),
      ...("unresolved" in update ? { unresolved: update.unresolved } : {}),
      ...("speaker" in update ? { speaker: update.speaker } : {}),
      updatedAt: new Date().toISOString(),
    };
    // Explicit `undefined` clears nullable temporal links: `prepareUpdate`
    // above assigns the key with value undefined, so strip undefined keys
    // rather than leaving `{ validFrom: undefined }` behind.
    // 显式 `undefined` 清空可空时间字段：上面的 `prepareUpdate` 已把键设为 undefined，
    // 这里删掉值为 undefined 的新增键，确保序列化与返回对象都不残留空值键。
    for (const key of ["validFrom", "supersededBy", "unresolved", "speaker"] as const) {
      if (next[key] === undefined) delete next[key];
    }
    return next;
  }

  stageMutation(
    entry: MemoryEntry,
    options: { acceptFileEdit?: boolean; version?: { change: string; entryBefore: MemoryEntry } } = {},
  ): string {
    const row = this.#db.prepare("SELECT * FROM memories WHERE id = ?").get(entry.id);
    const previous = row === undefined ? undefined : this.rowToEntry(row as Record<string, unknown>);
    const sourceStatus = previous?.status ?? entry.status;
    const source = this.memoryPath(entry.id, sourceStatus);
    const target = this.memoryPath(entry.id, entry.status);
    const sourceText = readOptionalFile(source);
    const targetText = source === target ? sourceText : readOptionalFile(target);
    if (previous !== undefined && !options.acceptFileEdit) {
      const parsed = sourceText === undefined ? undefined : parseMemoryFile(sourceText);
      if (parsed === undefined || parsed.summary !== previous.summary || parsed.content !== (previous.content || previous.summary)
        || parsed.type !== previous.type || parsed.sensitivity !== previous.sensitivity || parsed.status !== previous.status) {
        throw new Error(`Memory ${entry.id} changed on disk; sync the file before updating it.`);
      }
    }
    if (!options.acceptFileEdit && source !== target && targetText !== undefined && hashOptional(targetText) !== hashOptional(renderMemoryFile(entry))) {
      throw new Error(`Memory ${entry.id} already has a conflicting file at its destination.`);
    }
    const id = randomUUID();
    this.#db.prepare("INSERT INTO memory_mutations (id, entry) VALUES (?, ?)").run(id, JSON.stringify({
      entry, sourceStatus, sourceHash: hashOptional(sourceText), targetHash: hashOptional(targetText),
      ...(options.version === undefined ? {} : { version: options.version }),
    }));
    return id;
  }

  pendingMutationIds(): string[] {
    const rows = this.#db.prepare("SELECT id FROM memory_mutations ORDER BY rowid").all() as Array<{ id: string }>;
    return rows.map((row) => row.id);
  }

  pendingMutations(): Array<{ id: string; memoryId: string; summary: string }> {
    const rows = this.#db.prepare("SELECT id, entry FROM memory_mutations ORDER BY rowid").all() as Array<{ id: string; entry: string }>;
    return rows.map((row) => {
      const staged = JSON.parse(row.entry) as { entry: MemoryEntry };
      return { id: row.id, memoryId: staged.entry.id, summary: staged.entry.summary };
    });
  }

  discardMutation(id: string): void {
    this.#db.prepare("DELETE FROM memory_mutations WHERE id = ?").run(id);
  }

  async applyMutation(id: string, sequence?: number): Promise<MemoryEntry | undefined> {
    const row = this.#db.prepare("SELECT entry FROM memory_mutations WHERE id = ?").get(id) as { entry: string } | undefined;
    if (row === undefined) return undefined;
    const staged = JSON.parse(row.entry) as {
      entry: MemoryEntry;
      sourceStatus: MemoryStatus;
      sourceHash: string | null;
      targetHash: string | null;
      version?: { change: string; entryBefore: MemoryEntry };
    };
    const entry = staged.entry;
    const source = this.memoryPath(entry.id, staged.sourceStatus);
    const target = this.memoryPath(entry.id, entry.status);
    const sourceHash = hashOptional(readOptionalFile(source));
    const targetHash = source === target ? sourceHash : hashOptional(readOptionalFile(target));
    const desiredHash = hashOptional(renderMemoryFile(entry));
    const unchanged = sourceHash === staged.sourceHash && targetHash === staged.targetHash;
    const alreadyWritten = targetHash === desiredHash && (source === target || sourceHash === staged.sourceHash || sourceHash === null);
    if (!unchanged && !alreadyWritten) {
      throw new Error(`Memory ${entry.id} changed on disk during recovery; inspect the file before continuing.`);
    }
    await this.writeEntry(entry, staged.sourceStatus, staged.version === undefined
      ? undefined
      : { change: staged.version.change, entryBefore: staged.version.entryBefore, ...(sequence === undefined ? {} : { sequence }) });
    this.#db.prepare("DELETE FROM memory_mutations WHERE id = ?").run(id);
    return entry;
  }

  async list(options: { status?: MemoryStatus; type?: MemoryType } = {}): Promise<MemoryEntry[]> {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (options.status !== undefined) {
      clauses.push("status = ?");
      params.push(options.status);
    }
    if (options.type !== undefined) {
      clauses.push("type = ?");
      params.push(options.type);
    }
    const where = clauses.length === 0 ? "" : ` WHERE ${clauses.join(" AND ")}`;
    const rows = this.#db.prepare(`SELECT * FROM memories${where} ORDER BY updated_at DESC`).all(...params);
    return rows.map((row) => this.rowToEntry(row as Record<string, unknown>));
  }

  async get(id: string): Promise<MemoryEntry | undefined> {
    const row = this.#db.prepare("SELECT * FROM memories WHERE id = ?").get(id);
    return row === undefined ? undefined : this.rowToEntry(row as Record<string, unknown>);
  }

  /**
   * Read one entry on demand and count it as use, the way a recall does. This is
   * the second disclosure level: a recall returns summaries, and the body is only
   * opened when something actually asks for it.
   * 按需读取一条记忆，并像召回一样计为一次使用。这是第二个披露层级：召回只返回摘要，
   * 只有当真有东西来要时，才打开正文。
   */
  async read(id: string): Promise<MemoryEntry | undefined> {
    const entry = await this.get(id);
    if (entry === undefined) return undefined;
    await this.touch(id);
    return { ...entry, accessCount: entry.accessCount + 1, lastAccessedAt: new Date().toISOString() };
  }

  /** The owner-editable .md file behind an entry; absent for an unknown id. 条目对应、所有者可编辑的 .md 文件；未知 id 返回 undefined。 */
  filePathFor(id: string, status: MemoryStatus): string {
    return this.memoryPath(id, status);
  }

  /**
   * Bigram lexical recall with governance filters. Scoring is the matched-term
   * ratio, nudged by recency and usage so a fresh, frequently used memory wins
   * ties. Recency decays from when the remembered thing happened (createdAt),
   * not from when the row was last edited.
   * bigram 词法召回，带治理过滤。评分是命中词占比，再以新鲜度和使用次数微调，使较新、
   * 常用的记忆在平分时胜出。新鲜度从“事情发生的时间”（createdAt）起算，而不是从行
   * 最后被编辑的时间起算。
   *
   * minRatio lowers the match floor for long natural-language questions. The
   * default 0.2 assumes keyword-style queries where 20% term overlap is
   * meaningful; a 30-token sentence sharing 3 tokens with a memory is a 10%
   * overlap and would be dropped. The memory benchmark exposes it so the
   * floor's cost is measured rather than assumed.
   * minRatio 为长自然语言问题下调命中下限。默认 0.2 假定关键词式查询——20% 的词命中
   * 才有意义；而一句 30 个词的话与记忆共享 3 个词只有 10%，会被丢掉。记忆基准把它
   * 暴露出来，让下限的代价被测量，而不是被默认。
   */
  async recall(query: string, options: { maxResults?: number; includeSecret?: boolean; minRatio?: number; expandVariants?: boolean; nowMs?: number; additionalQueries?: string[] } = {}): Promise<MemoryRecallMatch[]> {
    // nowMs overrides the recency clock for deterministic evaluation; production callers omit it and use the wall clock.
    // nowMs 覆盖新近度计算所用的时钟，以便确定性评估；生产调用方不传它，仍使用真实时钟。
    const nowMs = options.nowMs ?? Date.now();
    const terms = tokenize(query).slice(0, 128);
    if (terms.length === 0) return [];
    const direct = new Set(terms);
    const expandVariants = options.expandVariants === true;
    const plan = expandVariants ? expandInflectionAndSpellingTerms(terms) : { variantWeights: new Map<string, ReadonlyMap<string, number>>(), candidateTerms: terms };

    // Typo recovery ONLY for substantive Latin words absent from the vocabulary
    // table (never rewrites a valid rare word into a different frequent word).
    // 拼写纠错只在拉丁实词完全不在词表中出现时触发（绝不把真实存在的罕见词改成别的常用词）。
    const latinTerms = expandVariants ? terms.filter((t) => t.length >= 5 && isSubstantiveTerm(t)) : [];
    const presentTerms = new Set<string>();
    for (let start = 0; start < latinTerms.length; start += 300) {
      const chunk = latinTerms.slice(start, start + 300);
      const ph = chunk.map(() => "?").join(", ");
      const cRows = this.#db.prepare(`SELECT term FROM memory_terms WHERE term IN (${ph}) GROUP BY term`).all(...chunk) as Array<{ term: string }>;
      for (const r of cRows) presentTerms.add(String(r.term));
    }
    const zeroCountTerms = latinTerms.filter((t) => !presentTerms.has(t));
    const spellingFixes = zeroCountTerms.length === 0 ? new Map<string, string[]>() : recoverUnknownTermSpellings({
      unknownTerms: zeroCountTerms,
      queryCandidates: (prefix: string) => (this.#db.prepare("SELECT DISTINCT term FROM memory_terms WHERE substr(term, 1, 3) = ? LIMIT 400").all(prefix) as Array<{ term: string }>).map((r) => String(r.term)),
    });

    const morph = new Set<string>();
    for (const term of direct) {
      for (const variant of englishMorphVariants(term)) if (!direct.has(variant)) morph.add(variant);
    }
    const familyVariants = new Set<string>();
    for (const variants of plan.variantWeights.values()) {
      for (const v of variants.keys()) if (!direct.has(v) && !morph.has(v)) familyVariants.add(v);
    }
    const typoVariants = new Set<string>();
    for (const variants of spellingFixes.values()) {
      for (const v of variants) {
        if (!direct.has(v) && !morph.has(v)) typoVariants.add(v);
        familyVariants.delete(v);
      }
    }
    const expanded = new Set([...expandedRecallTerms(query, direct), ...morph, ...familyVariants, ...typoVariants]);
    const morphVariantsOf = new Map<string, string[]>();
    for (const term of direct) {
      const variants = englishMorphVariants(term);
      if (variants.length > 0) morphVariantsOf.set(term, variants);
    }
    const searchTerms = [...new Set([...terms, ...expanded])].slice(0, 700);

    const now = new Date().toISOString();
    const rowSql = `
      SELECT m.id, m.type, m.status, m.confidence, m.sensitivity, m.source_run_id, m.source_evidence_ids,
        m.summary, m.content, m.created_at, m.updated_at, m.expires_at, m.access_count, m.last_accessed_at,
        m.valid_from, m.recorded_at, m.superseded_by, m.unresolved, m.speaker, t.term, w.weight
      FROM memory_terms t
      JOIN memories m ON m.id = t.memory_id
      JOIN memory_term_weights w ON w.memory_id = t.memory_id AND w.term = t.term
      WHERE t.term IN (`;
    const tailSql = `
        AND m.status = 'active'
        AND (m.expires_at IS NULL OR m.expires_at > ?)
        AND (m.valid_from IS NULL OR substr(m.valid_from, 1, 10) <= substr(?, 1, 10))
        AND (m.sensitivity != 'secret' OR ? = 1)`;
    const rows: Array<Record<string, unknown> & { term: string; weight: number }> = [];
    for (let start = 0; start < searchTerms.length; start += 300) {
      const chunk = searchTerms.slice(start, start + 300);
      const placeholders = chunk.map(() => "?").join(", ");
      const chunkRows = this.#db.prepare(`${rowSql}${placeholders})${tailSql}`).all(...chunk, now, now, options.includeSecret === true ? 1 : 0) as Array<Record<string, unknown> & { term: string; weight: number }>;
      rows.push(...chunkRows);
    }

    const byId = new Map<string, { matched: Set<string>; weights: Map<string, number>; entry: MemoryEntry }>();
    for (const row of rows) {
      const id = String(row.id);
      let bucket = byId.get(id);
      if (bucket === undefined) {
        bucket = { matched: new Set(), weights: new Map<string, number>(), entry: this.rowToEntry(row) };
        byId.set(id, bucket);
      }
      bucket.matched.add(row.term);
      const wScale = direct.has(row.term) ? 1 : typoVariants.has(row.term) ? 0.5 : familyVariants.has(row.term) ? 0.85 : 1;
      bucket.weights.set(row.term, Number(row.weight) * wScale);
    }

    // Map each query term to its best variant weight in this document (1 exact,
    // 0.9 UK/US spelling, 0.85 inflection, 0.75 plural, 0.5 typo) so one query
    // term never counts twice when several inflections appear.
    // 把每个查询词映射到本文档中最佳命中变体的权重（精确 1、英美拼写 0.9、词形变形 0.85、
    // 复数 0.75、拼写修正 0.5），使同一个查询词绝不会因多个变形同时出现而重复计分。
    const termMatchWeight = (matched: ReadonlySet<string>, queryTerm: string): number => {
      if (matched.has(queryTerm)) return 1;
      let best = 0;
      const vars = plan.variantWeights.get(queryTerm);
      if (!expandVariants) {
        return englishMorphVariants(queryTerm).some((v) => matched.has(v)) ? 0.75 : 0;
      }
      if (vars !== undefined) {
        for (const [v, w] of vars) {
          if (v === queryTerm || !matched.has(v)) continue;
          if (typoVariants.has(v)) continue; // typo handled below at 0.5
          const eff = morph.has(v) ? Math.min(w, 0.75) : w;
          if (eff > best) best = eff;
        }
      }
      if (best > 0) return best;
      const fixes = spellingFixes.get(queryTerm);
      if (fixes !== undefined && fixes.some((v) => matched.has(v))) return 0.5;
      return 0;
    };

    // Precompute query vector templates per content term; only variants actually
    // present in candidate docs contribute to a document's query cosine vector.
    // 预计算各实词的查询向量模板；只有出现在候选文档中的变体才计入该文档的余弦查询向量。
    const contentQueryTerms = terms.filter(isSubstantiveTerm);
    const vectorTemplates = new Map<string, Map<string, number>>();
    for (const term of contentQueryTerms) {
      const vec = new Map<string, number>([[term, 1]]);
      const vars = plan.variantWeights.get(term);
      if (vars !== undefined) {
        for (const [v, w] of vars) if (v !== term && !typoVariants.has(v) && !direct.has(v)) vec.set(v, w);
      }
      const fixes = spellingFixes.get(term);
      if (fixes !== undefined) for (const v of fixes) if (!vec.has(v)) vec.set(v, 0.5);
      vectorTemplates.set(term, vec);
    }

    // Batch DF across all candidate terms (chunked to stay below SQLite bind limits).
    // 批量统计全部候选词 DF（分块查询避免超出 SQLite 绑定参数上限）。
    const dfMap = new Map<string, number>();
    for (let start = 0; start < searchTerms.length; start += 300) {
      const chunk = searchTerms.slice(start, start + 300);
      const ph = chunk.map(() => "?").join(", ");
      const dRows = this.#db.prepare(`SELECT term, COUNT(DISTINCT memory_id) AS count FROM memory_terms WHERE term IN (${ph}) GROUP BY term`).all(...chunk) as Array<{ term: string; count: number }>;
      for (const r of dRows) dfMap.set(String(r.term), Number(r.count));
    }
    const total = (this.#db.prepare("SELECT COUNT(*) AS count FROM memories WHERE status = 'active'").get() as { count: number }).count;
    const idf = new Map<string, number>();
    for (const t of searchTerms) {
      const c = dfMap.get(t) ?? 0;
      idf.set(t, Math.log(1 + (total - c + 0.5) / (c + 0.5)));
    }
    const docNorms = this.fullDocumentNorms([...byId.keys()], idf);

    // Per-term family document frequency cached per query so IDF reflects the
    // family (`favorite` + `favourite`), not only the rare spelling in query.
    // 每个查询词族缓存一次“词族 DF”（如 `favorite` + `favourite` 的总文档频次），
    // 避免语料常用英式拼写时美式查询词 IDF 虚高。
    const familyIdf = new Map<string, number>();
    for (const term of contentQueryTerms) {
      if (!expandVariants) {
        const c0 = Math.min(total, dfMap.get(term) ?? 0);
        familyIdf.set(term, Math.log(1 + (total - c0 + 0.5) / (c0 + 0.5)));
        continue;
      }
      const vSet = new Set<string>([term]);
      for (const v of plan.variantWeights.get(term)?.keys() ?? []) if (!typoVariants.has(v)) vSet.add(v);

      const varsArr = [...vSet].slice(0, 30);
      const ph = varsArr.map(() => "?").join(", ");
      const row = this.#db.prepare(`SELECT COUNT(DISTINCT memory_id) AS count FROM memory_terms WHERE term IN (${ph})`).get(...varsArr) as { count: number };
      const c = Math.min(total, Number(row.count));
      familyIdf.set(term, Math.log(1 + (total - c + 0.5) / (c + 0.5)));
    }

    const matches: MemoryRecallMatch[] = [];
    for (const [memoryId, bucket] of byId) {
      const { matched, entry } = bucket;
      const directMatches = [...matched].filter((term) => direct.has(term)).length;
      const substantive = [...matched].filter((term) => (direct.has(term) || expanded.has(term))
        && isSubstantiveTerm(term)).length;
      if (substantive === 0) continue;
      const queryVector = new Map<string, number>();
      for (const [qTerm, vec] of vectorTemplates) {
        let activeNorm = 0;
        for (const [vTerm, vWeight] of vec) {
          if (vTerm === qTerm || (expandVariants && bucket.weights.has(vTerm))) {
            activeNorm += vWeight * vWeight;
          }
        }
        if (activeNorm > 0) {
          for (const [vTerm, vWeight] of vec) {
            if (vTerm === qTerm || (expandVariants && bucket.weights.has(vTerm))) {
              queryVector.set(vTerm, (queryVector.get(vTerm) ?? 0) + (vWeight / Math.sqrt(activeNorm)) * (1 / Math.sqrt(contentQueryTerms.length)));
            }
          }
        }
      }

      let expandedMatches = [...matched].filter((t) => !direct.has(t) && !familyVariants.has(t) && !typoVariants.has(t)).length;
      if (query.includes("周报") && !/(周报|每周|周[一二三四五六日天末]|星期[一二三四五六日天末])/.test(`${entry.summary} ${entry.content}`)) {
        expandedMatches *= 0.5;
      }
      const ratio = Math.min(1, (directMatches + expandedMatches * 0.5) / terms.length);

      let contentHits = 0;
      for (const t of contentQueryTerms) {
        const w = termMatchWeight(matched, t);
        if (w === 1) contentHits += 1;
        else if (w >= 0.8) contentHits += w;
        else if (w > 0) contentHits += w;
      }
      const contentRatio = contentQueryTerms.length > 0 ? Math.min(1, contentHits / contentQueryTerms.length) : ratio;

      let weightedHit = 0;
      let weightedTotal = 0;
      for (const term of contentQueryTerms) {
        const weight = familyIdf.get(term) ?? 1;
        weightedTotal += weight;
        const mw = termMatchWeight(matched, term);
        if (mw >= 0.8) weightedHit += weight * mw;
        else if (mw > 0) weightedHit += weight * mw;
      }
      for (const term of matched) {
        if (!expanded.has(term) || direct.has(term) || morph.has(term) || familyVariants.has(term) || typoVariants.has(term) || !isSubstantiveTerm(term)) continue;
        const weight = idf.get(term) ?? 1;
        weightedHit += weight * 0.25;
      }
      const idfCoverage = weightedTotal > 0 ? Math.min(1, weightedHit / weightedTotal) : ratio;
      const cosine = this.cosineFromWeights(bucket.weights, docNorms.get(memoryId) ?? 0, queryVector, idf);
      const preferenceBoost = entry.type === "preference" ? 0.03 : 0;
      // Speaker attribution is a soft bonus, never a penalty on non-matching speakers.
      // 说话人归属是软加分，绝不扣非匹配说话人的分。
      const speakerBonus = speakerMatchesQuery(entry.speaker, query) ? SPEAKER_MATCH_BOOST : 0;
      const distinctive = [...matched].some((term) => direct.has(term)
        && !LATIN_STOPWORDS.has(term) && !CJK_FUNCTION_WORDS.has(term)
        && (dfMap.get(term) ?? total) <= Math.max(1, Math.floor(total * 0.25)));
      // A memory matching a distinctive family variant of a content term also
      // qualifies for the rare-term preference floor when the query named it.
      // 若记忆命中了查询里某个稀有实词的非精确词族变形，也允许享受偏好低门槛（前提是该词族 DF 稀疏）。
      const distinctiveFamily = expandVariants && contentQueryTerms.some((t) => termMatchWeight(matched, t) > 0 && (familyIdf.get(t) ?? 0) > Math.log(4));
      const floor = entry.type === "preference" && (distinctive || distinctiveFamily)
        ? Math.min(options.minRatio ?? 0.2, PREFERENCE_MIN_RATIO)
        : (options.minRatio ?? 0.2);
      if (ratio < floor && contentRatio < floor && cosine < COSINE_ONLY_FLOOR) continue;
      const recencyBoost = Math.min(1, Math.max(0, 1 - (nowMs - Date.parse(entry.createdAt)) / (90 * 24 * 3600 * 1000)));
      const usageBoost = Math.min(0.1, entry.accessCount * 0.01);
      // Weight content-term coverage over the stopword-inclusive ratio and
      // cosine: in the full-protocol A/B this keeps recallAll@6 flat while the
      // speaker attribution change cuts category-5 traps. 相比含虚词比率与余弦，
      // 更重内容词覆盖率：标准协议 A/B 中它与说话人归属一起保持 recallAll@6 持平
      // 并把 cat-5 诱饵率降下来。
      const combined = contentQueryTerms.length > 0
        ? 0.35 * idfCoverage + 0.2 * cosine + 0.45 * contentRatio
        : Math.max(ratio, contentRatio);
      matches.push({
        entry,
        score: Number(Math.min(1, combined + recencyBoost * 0.05 + usageBoost * 0.5 + preferenceBoost + speakerBonus).toFixed(3)),
        matchedTerms: [...matched],
      });
    }
    if (matches.length > 1) {
      const { applySupersedes } = await import("./conflict.ts");
      const subjects = matches.map((match) => ({
        id: match.entry.id,
        summary: match.entry.summary,
        type: match.entry.type,
        createdAt: match.entry.createdAt,
        unresolved: match.entry.unresolved === true,
        score: match.score,
      }));
      const survivorIds = new Set(applySupersedes(subjects).map((subject) => subject.id));
      if (survivorIds.size < subjects.length) {
        const matchById = new Map(matches.map((match) => [match.entry.id, match]));
        // A newer replacement may describe the change without repeating the old wording,
        // so it inherits the strongest lexical relevance of the fact it replaces. This
        // keeps current truth above downstream score floors and lets supersession retire
        // the stale match before it can reach a context window.
        // 较新的替代句可能只描述变化而未重复旧措辞，因此继承被取代事实的最强词法相关性。
        // 这使当前事实保持在下游分数下限之上，让取代规则先淘汰旧命中，阻止其进入上下文。
        for (const older of subjects) {
          if (survivorIds.has(older.id)) continue;
          for (const newer of subjects) {
            if (!survivorIds.has(newer.id)) continue;
            const kept = applySupersedes([newer, older]);
            if (kept.length !== 1 || kept[0]!.id !== newer.id) continue;
            const target = matchById.get(newer.id);
            if (target !== undefined) target.score = Number(Math.max(target.score, older.score).toFixed(3));
          }
        }
      }
    }
    matches.sort((left, right) => right.score - left.score || Number(right.entry.type === "preference") - Number(left.entry.type === "preference"));
    const limit = Math.max(0, Math.min(100, Math.floor(options.maxResults ?? 4)));
    let ordered = matches;
    if (limit > 0 && this.#semanticReranker !== undefined && this.shouldUseSemanticRecall(query)) {
      const hybrid = await this.semanticRecall(query, options, matches, nowMs).catch(() => undefined);
      if (hybrid !== undefined && hybrid.length > 0) ordered = hybrid;
    }
    const selected = ordered.slice(0, limit);
    for (const match of selected) await this.touch(match.entry.id);
    return selected;
  }

  /** Semantic reranking is for Latin-script queries; Chinese keeps the lexical path. 语义重排用于拉丁文字查询；中文保持词法路径。 */
  private shouldUseSemanticRecall(query: string): boolean {
    return /[a-z]/i.test(query) && !/[\u3400-\u9fff]/u.test(query);
  }

  /**
   * Loads cached vectors for the given text map and embeds only missing or
   * changed texts. `table` is one of two fixed internal cache tables.
   * 读取文本映射的缓存向量，只编码缺失或已变化文本；`table` 仅限两张固定内部缓存表。
   */
  private async cachedSemanticVectors(
    table: "memory_semantic_vectors" | "memory_semantic_context_vectors",
    reranker: SemanticReranker,
    texts: ReadonlyMap<string, string>,
  ): Promise<Map<string, Float32Array>> {
    const existing = new Map<string, { hash: string; vector: Float32Array }>();
    const storedRows = this.#db.prepare(`SELECT memory_id, text_hash, vector FROM ${table} WHERE model = ?`).all(reranker.modelId) as Array<{ memory_id: string; text_hash: string; vector: Uint8Array }>;
    for (const row of storedRows) {
      const bytes = new Uint8Array(row.vector);
      if (bytes.byteLength === 0 || bytes.byteLength % 4 !== 0) continue;
      const copy = new ArrayBuffer(bytes.byteLength);
      new Uint8Array(copy).set(bytes);
      existing.set(String(row.memory_id), { hash: String(row.text_hash), vector: new Float32Array(copy) });
    }
    const missing: Array<{ id: string; text: string; hash: string }> = [];
    for (const [id, text] of texts) {
      const hash = createHash("sha256").update(text).digest("hex");
      const stored = existing.get(id);
      if (stored === undefined || stored.hash !== hash) missing.push({ id, text, hash });
    }
    if (missing.length > 0) {
      const vectors = await reranker.embedDocuments(missing.map((item) => item.text));
      if (vectors.length !== missing.length) throw new Error("Embedding backend returned the wrong vector count.");
      const insert = this.#db.prepare(`
        INSERT INTO ${table} (memory_id, model, dim, text_hash, vector)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(memory_id) DO UPDATE SET model = excluded.model, dim = excluded.dim,
          text_hash = excluded.text_hash, vector = excluded.vector
      `);
      this.#db.exec("BEGIN");
      try {
        for (let i = 0; i < missing.length; i += 1) {
          const item = missing[i]!;
          const vector = vectors[i]!;
          insert.run(item.id, reranker.modelId, vector.length, item.hash, Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength));
          existing.set(item.id, { hash: item.hash, vector });
        }
        this.#db.exec("COMMIT");
      } catch (error) {
        this.#db.exec("ROLLBACK");
        throw error;
      }
    }
    return new Map([...existing].map(([id, item]) => [id, item.vector]));
  }

  /**
   * Loads cached vectors for derived fact keys and embeds only missing keys.
   * Fact keys are keyed by memory id plus the text hash, so multiple keys per
   * memory coexist and stale vectors are ignored when the key set changes.
   * 读取派生事实键的缓存向量，只编码缺失项。键由记忆 id 与文本哈希组成，因此每条
   * 记忆可有多个事实键；键集合变化后旧向量会被忽略。
   */
  private async cachedSemanticFactVectors(
    reranker: SemanticReranker,
    keysByMemory: ReadonlyMap<string, ReadonlyMap<string, string>>,
  ): Promise<Map<string, Map<string, Float32Array>>> {
    const existing = new Map<string, Map<string, Float32Array>>();
    const storedRows = this.#db.prepare(`
      SELECT memory_id, fact_hash, vector FROM memory_semantic_fact_vectors WHERE model = ?
    `).all(reranker.modelId) as Array<{ memory_id: string; fact_hash: string; vector: Uint8Array }>;
    for (const row of storedRows) {
      const bytes = new Uint8Array(row.vector);
      if (bytes.byteLength === 0 || bytes.byteLength % 4 !== 0) continue;
      const copy = new ArrayBuffer(bytes.byteLength);
      new Uint8Array(copy).set(bytes);
      const memoryId = String(row.memory_id);
      const factHash = String(row.fact_hash);
      if (keysByMemory.get(memoryId)?.has(factHash) !== true) continue;
      let byHash = existing.get(memoryId);
      if (byHash === undefined) {
        byHash = new Map();
        existing.set(memoryId, byHash);
      }
      byHash.set(factHash, new Float32Array(copy));
    }
    const missing: Array<{ memoryId: string; factHash: string; text: string }> = [];
    for (const [memoryId, byHash] of keysByMemory) {
      for (const [factHash, text] of byHash) {
        if (existing.get(memoryId)?.has(factHash) !== true) missing.push({ memoryId, factHash, text });
      }
    }
    if (missing.length > 0) {
      const vectors = await reranker.embedDocuments(missing.map((item) => item.text));
      if (vectors.length !== missing.length) throw new Error("Embedding backend returned the wrong fact vector count.");
      const insert = this.#db.prepare(`
        INSERT INTO memory_semantic_fact_vectors (memory_id, fact_hash, model, dim, vector)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(memory_id, fact_hash) DO UPDATE SET model = excluded.model, dim = excluded.dim, vector = excluded.vector
      `);
      this.#db.exec("BEGIN");
      try {
        for (let i = 0; i < missing.length; i += 1) {
          const item = missing[i]!;
          const vector = vectors[i]!;
          insert.run(item.memoryId, item.factHash, reranker.modelId, vector.length, Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength));
          let byHash = existing.get(item.memoryId);
          if (byHash === undefined) {
            byHash = new Map();
            existing.set(item.memoryId, byHash);
          }
          byHash.set(item.factHash, vector);
        }
        this.#db.exec("COMMIT");
      } catch (error) {
        this.#db.exec("ROLLBACK");
        throw error;
      }
    }
    return existing;
  }

  /**
   * Multi-key local recall: raw dense top-100 union lexical top-16 union
   * context-window dense top-30; cross-encoder reranks raw candidates and the
   * contextual keys (discounted by one logit), then a soft speaker-attribution
   * penalty is applied. Context keys only retrieve the center turn. Raw recall
   * retains superseded diagnostic matches exactly like the lexical path;
   * downstream context builders apply supersession. The ordered result is
   * cached per store revision so the benchmark's 6/10/16 calls on one query
   * share a single rerank pass.
   *
   * 多键本地召回：原文向量 top-100、词法 top-16 与上下文窗口向量 top-30 合并；
   * 交叉编码器分别评估原候选与上下文键（后者减 1 分），再施加软说话人归属惩罚。
   * 上下文键只用于召回中心 turn。原始召回与词法路径一样保留被取代的诊断性命中，
   * 由下游上下文构建器处理取代。排序结果按 Store 版本缓存，使基准对同一问题的
   * 6/10/16 三次调用只做一次重排。
   */
  private async semanticRecall(
    query: string,
    options: { includeSecret?: boolean; minRatio?: number; expandVariants?: boolean; nowMs?: number; additionalQueries?: string[] },
    lexicalMatches: readonly MemoryRecallMatch[],
    nowMs: number,
  ): Promise<MemoryRecallMatch[] | undefined> {
    const reranker = this.#semanticReranker;
    if (reranker === undefined) return undefined;
    const additionalQueries = [...new Set((options.additionalQueries ?? []).filter((item) => typeof item === "string").map((item) => item.trim()).filter((item) => item.length > 2))].slice(0, 8);
    const cacheKey = JSON.stringify([query, additionalQueries, options.includeSecret === true, options.minRatio ?? null, options.expandVariants === true]);
    if (this.#semanticCache !== undefined && this.#semanticCache.revision === this.#semanticRevision && this.#semanticCache.key === cacheKey) {
      return this.#semanticCache.matches;
    }
    const revision = this.#semanticRevision;
    const now = new Date(nowMs).toISOString();
    const rows = this.#db.prepare(`
      SELECT rowid AS source_order, * FROM memories
      WHERE status = 'active'
        AND (expires_at IS NULL OR expires_at > ?)
        AND (valid_from IS NULL OR substr(valid_from, 1, 10) <= substr(?, 1, 10))
        AND (sensitivity != 'secret' OR ? = 1)
      ORDER BY rowid
    `).all(now, now, options.includeSecret === true ? 1 : 0) as Array<Record<string, unknown>>;
    const entries = rows.map((row) => this.rowToEntry(row));
    if (entries.length < SEMANTIC_MIN_MEMORIES) return undefined;
    const textOf = (entry: MemoryEntry): string => entry.content.trim().length > 0 ? entry.content.trim() : entry.summary;
    const includeSecret = options.includeSecret === true;
    const cachedIndex = this.#semanticIndexCache;
    let index = cachedIndex !== undefined
      && cachedIndex.revision === revision
      && cachedIndex.includeSecret === includeSecret
      && cachedIndex.ids.length === entries.length
      && cachedIndex.ids.every((id, position) => id === entries[position]!.id)
      ? cachedIndex
      : undefined;
    if (index === undefined) {
      const rawTexts = new Map(entries.map((entry) => [entry.id, textOf(entry)]));
      const groups = new Map<string, MemoryEntry[]>();
      for (const entry of entries) {
        if (entry.sourceRunId === undefined) continue;
        const key = `${entry.sourceRunId}\u0000${entry.createdAt}`;
        const group = groups.get(key);
        if (group === undefined) groups.set(key, [entry]);
        else group.push(entry);
      }
      const contextTexts = new Map(entries.map((entry) => [entry.id, textOf(entry)]));
      let hasContextWindow = false;
      for (const group of groups.values()) {
        if (group.length < 2) continue;
        hasContextWindow = true;
        for (let i = 0; i < group.length; i += 1) {
          const parts: string[] = [];
          for (let offset = -SEMANTIC_CONTEXT_WINDOW_RADIUS; offset <= SEMANTIC_CONTEXT_WINDOW_RADIUS; offset += 1) {
            const neighbour = i + offset;
            if (neighbour >= 0 && neighbour < group.length) parts.push(textOf(group[neighbour]!));
          }
          contextTexts.set(group[i]!.id, parts.join(" | "));
        }
      }
      const rawVectors = await this.cachedSemanticVectors("memory_semantic_vectors", reranker, rawTexts);
      const contextVectors = hasContextWindow
        ? await this.cachedSemanticVectors("memory_semantic_context_vectors", reranker, contextTexts)
        : undefined;
      const activeIds = new Set(entries.map((entry) => entry.id));
      const factKeysByMemory = new Map<string, Map<string, string>>();
      const factKeyRows = this.#db.prepare(`
        SELECT memory_id, fact_hash, fact_text FROM memory_semantic_fact_keys
      `).all() as Array<{ memory_id: string; fact_hash: string; fact_text: string }>;
      for (const row of factKeyRows) {
        const memoryId = String(row.memory_id);
        if (!activeIds.has(memoryId)) continue;
        let byHash = factKeysByMemory.get(memoryId);
        if (byHash === undefined) {
          byHash = new Map();
          factKeysByMemory.set(memoryId, byHash);
        }
        byHash.set(String(row.fact_hash), String(row.fact_text));
      }
      const factVectors = factKeysByMemory.size === 0
        ? undefined
        : await this.cachedSemanticFactVectors(reranker, factKeysByMemory);
      index = {
        revision,
        includeSecret,
        ids: entries.map((entry) => entry.id),
        rawVectors,
        ...(contextVectors === undefined ? {} : { contextVectors }),
        ...(factVectors === undefined ? {} : { factVectors, factTexts: factKeysByMemory }),
        rawTexts,
        contextTexts,
      };
      if (revision === this.#semanticRevision) this.#semanticIndexCache = index;
    }
    const { rawVectors, contextVectors, factVectors, factTexts, rawTexts, contextTexts } = index;
    const queryVectors = await Promise.all([query, ...additionalQueries].map((item) => reranker.embedQuery(item)));
    const dot = (vector: Float32Array): number => {
      let best = Number.NEGATIVE_INFINITY;
      for (const queryVector of queryVectors) {
        let sum = 0;
        const length = Math.min(vector.length, queryVector.length);
        for (let j = 0; j < length; j += 1) sum += vector[j]! * queryVector[j]!;
        if (sum > best) best = sum;
      }
      return best;
    };
    const rankByVectors = (vectors: ReadonlyMap<string, Float32Array>): Array<{ entry: MemoryEntry; score: number }> => entries
      .map((entry) => ({ entry, score: vectors.get(entry.id) === undefined ? Number.NEGATIVE_INFINITY : dot(vectors.get(entry.id)!) }))
      .sort((left, right) => right.score - left.score);
    const dense = rankByVectors(rawVectors).slice(0, SEMANTIC_DENSE_TOP);
    const contextDense = contextVectors === undefined ? [] : rankByVectors(contextVectors).slice(0, SEMANTIC_CONTEXT_TOP);
    const factDense: Array<{ entry: MemoryEntry; factHash: string; factText: string; score: number }> = [];
    const factSimById = new Map<string, number>();
    if (factVectors !== undefined) {
      for (const entry of entries) {
        const byHash = factVectors.get(entry.id);
        const texts = factTexts?.get(entry.id);
        if (byHash === undefined || texts === undefined) continue;
        for (const [factHash, vector] of byHash) {
          const factText = texts.get(factHash);
          if (factText === undefined) continue;
          const similarity = dot(vector);
          factDense.push({ entry, factHash, factText, score: similarity });
          if (similarity > (factSimById.get(entry.id) ?? Number.NEGATIVE_INFINITY)) factSimById.set(entry.id, similarity);
        }
      }
      factDense.sort((left, right) => right.score - left.score);
    }
    const topFacts = factDense.slice(0, SEMANTIC_FACT_TOP);
    const candidates: MemoryEntry[] = [];
    const seen = new Set<string>();
    for (const item of dense) {
      if (!seen.has(item.entry.id)) {
        seen.add(item.entry.id);
        candidates.push(item.entry);
      }
    }
    for (const match of lexicalMatches.slice(0, SEMANTIC_LEXICAL_TOP)) {
      if (!seen.has(match.entry.id)) {
        seen.add(match.entry.id);
        candidates.push(match.entry);
      }
    }
    for (const item of contextDense) {
      if (!seen.has(item.entry.id)) {
        seen.add(item.entry.id);
        candidates.push(item.entry);
      }
    }
    for (const item of topFacts) {
      if (!seen.has(item.entry.id)) {
        seen.add(item.entry.id);
        candidates.push(item.entry);
      }
    }
    if (candidates.length === 0) return undefined;
    const rerankScores = await reranker.rerank(query, candidates.map((entry) => ({ id: entry.id, text: textOf(entry) })));
    if (rerankScores.length !== candidates.length) throw new Error("Cross-encoder returned the wrong score count.");
    const contextEntries = contextDense.map((item) => item.entry);
    const contextRerankScores = contextEntries.length === 0
      ? []
      : await reranker.rerank(query, contextEntries.map((entry) => ({ id: entry.id, text: contextTexts.get(entry.id) ?? textOf(entry) })));
    if (contextRerankScores.length !== contextEntries.length) throw new Error("Cross-encoder returned the wrong context score count.");
    const contextScoreById = new Map<string, number>();
    for (let i = 0; i < contextEntries.length; i += 1) {
      const entry = contextEntries[i]!;
      const existingScore = contextScoreById.get(entry.id);
      const score = contextRerankScores[i] ?? Number.NEGATIVE_INFINITY;
      if (existingScore === undefined || score > existingScore) contextScoreById.set(entry.id, score);
    }
    const factRerankScores = topFacts.length === 0
      ? []
      : await reranker.rerank(query, topFacts.map((item) => ({ id: `${item.entry.id}:${item.factHash}`, text: item.factText })));
    if (factRerankScores.length !== topFacts.length) throw new Error("Cross-encoder returned the wrong fact score count.");
    const factScoreById = new Map<string, number>();
    for (let i = 0; i < topFacts.length; i += 1) {
      const entry = topFacts[i]!.entry;
      const existingScore = factScoreById.get(entry.id);
      const score = factRerankScores[i] ?? Number.NEGATIVE_INFINITY;
      if (existingScore === undefined || score > existingScore) factScoreById.set(entry.id, score);
    }
    const namesSpeaker = entries.some((entry) => speakerMatchesQuery(entry.speaker, query));
    const scored = candidates.map((entry, order) => {
      const rawRerank = rerankScores[order] ?? Number.NEGATIVE_INFINITY;
      const contextualRerank = contextScoreById.get(entry.id);
      let score = contextualRerank === undefined ? rawRerank : Math.max(rawRerank, contextualRerank - SEMANTIC_CONTEXT_CE_OFFSET);
      const factRerank = factScoreById.get(entry.id);
      if (factRerank !== undefined) score = Math.max(score, factRerank + SEMANTIC_FACT_CE_OFFSET);
      // Fact vectors are already computed for candidate discovery; reuse their best cosine as a cheap tie-breaker.
      // 事实向量在候选发现阶段已经算好；复用其最高余弦相似度作为低成本的排序信号。
      score += SEMANTIC_FACT_DENSE_WEIGHT * (factSimById.get(entry.id) ?? 0);
      if (namesSpeaker && entry.speaker !== undefined && !speakerMatchesQuery(entry.speaker, query)) {
        score -= SEMANTIC_SPEAKER_MISMATCH_PENALTY;
      }
      return { entry, rawScore: score, order };
    });
    scored.sort((left, right) => right.rawScore - left.rawScore || left.order - right.order);
    const lexicalById = new Map(lexicalMatches.map((match) => [match.entry.id, match]));
    const matches: MemoryRecallMatch[] = scored
      .map((item) => ({
        entry: item.entry,
        score: Number((1 / (1 + Math.exp(-Math.max(-40, Math.min(40, item.rawScore))))).toFixed(4)),
        matchedTerms: lexicalById.get(item.entry.id)?.matchedTerms ?? [],
      }));
    if (revision === this.#semanticRevision) {
      this.#semanticCache = { key: cacheKey, revision, matches };
    }
    return matches;
  }

  /**
   * One batched query for full IDF-weighted document norms of candidate rows
   * (replaces N per-candidate `SELECT ... FROM memory_term_weights` calls while
   * keeping cosine's length normalization, which stops 1-word partial matches
   * from scoring an artificial cosine of 1.0).
   * 一条批量 SQL 取候选文档的完整 IDF 加权范数（替代原先每个候选一条范数查询的
   * N+1 写法，同时保留余弦的长度归一化，防止只命中一个词就虚拿余弦 1.0）。
   */
  private fullDocumentNorms(memoryIds: readonly string[], idf: ReadonlyMap<string, number>): Map<string, number> {
    if (memoryIds.length === 0) return new Map();
    // Chunk memory ids so large candidate sets never exceed SQLite's bound-variable limit.
    // 对记忆 id 分块查询，防止大候选集超出 SQLite 绑定变量数上限。
    const rows: Array<{ memory_id: string; term: string; weight: number }> = [];
    for (let start = 0; start < memoryIds.length; start += 300) {
      const chunk = memoryIds.slice(start, start + 300);
      const placeholders = chunk.map(() => "?").join(", ");
      rows.push(...(this.#db.prepare(`SELECT memory_id, term, weight FROM memory_term_weights WHERE memory_id IN (${placeholders})`)
        .all(...chunk) as Array<{ memory_id: string; term: string; weight: number }>));
    }
    const norms = new Map<string, number>();
    for (const row of rows) {
      const weight = (row.weight + 1e-3) * (idf.get(row.term) ?? 1);
      norms.set(row.memory_id, (norms.get(row.memory_id) ?? 0) + weight * weight);
    }
    return new Map([...norms].map(([id, sq]) => [id, Math.sqrt(sq)]));
  }

  /** Cosine from matched weights and the document's full norm (no per-candidate SQL). 用命中权重与全文档范数计算余弦（无逐候选 SQL）。 */
  private cosineFromWeights(weights: ReadonlyMap<string, number>, documentNorm: number, queryVector: ReadonlyMap<string, number>, idf: ReadonlyMap<string, number>): number {
    if (weights.size === 0 || queryVector.size === 0 || documentNorm === 0) return 0;
    let intersection = 0;
    for (const [term, value] of weights) {
      const weight = (value + 1e-3) * (idf.get(term) ?? 1);
      const queryWeight = queryVector.get(term);
      if (queryWeight !== undefined) intersection += weight * queryWeight;
    }
    const queryNorm = Math.sqrt([...queryVector.values()].reduce((sum, value) => sum + value * value, 0));
    return queryNorm === 0 ? 0 : intersection / (documentNorm * queryNorm);
  }

  /** Document frequency over the whole active library for the query's terms. 针对查询词，在整个活跃库上计算文档频率。 */
  private termDocumentFrequency(terms: readonly string[]): { idf: Map<string, number>; df: Map<string, number>; total: number } {
    if (terms.length === 0) return { idf: new Map(), df: new Map(), total: 0 };
    const placeholders = terms.map(() => "?").join(", ");
    const total = (this.#db.prepare("SELECT COUNT(*) AS count FROM memories WHERE status = 'active'").get() as { count: number }).count;
    const rows = this.#db.prepare(`SELECT term, COUNT(*) AS count FROM memory_terms WHERE term IN (${placeholders}) GROUP BY term`).all(...terms) as Array<{ term: string; count: number }>;
    const idf = new Map<string, number>();
    const df = new Map<string, number>();
    for (const row of rows) {
      idf.set(row.term, Math.log(1 + total / Math.max(1, row.count)));
      df.set(row.term, row.count);
    }
    return { idf, df, total };
  }

  async update(id: string, update: MemoryUpdate): Promise<MemoryEntry> {
    const next = await this.prepareUpdate(id, update);
    await this.writeEntry(next);
    return next;
  }

  async archive(id: string): Promise<MemoryEntry> {
    return this.update(id, { status: "archived" });
  }

  async restore(id: string): Promise<MemoryEntry> {
    return this.update(id, { status: "active" });
  }

  /**
   * Permanently removes one memory: both possible .md files, the index row,
   * its search terms and weights, and its version history.
   *
   * Files go first. If the process dies between the unlink and the row delete,
   * the next syncFromFiles() sees a row without a file and folds it into an
   * archived entry — recoverable. In the other order an orphan .md would be
   * re-added as a brand-new memory after its deletion was already recorded.
   * Callers stage no mutation across this call: MemoryGovernance recovers every
   * pending mutation before it deletes for real.
   *
   * 永久移除一条记忆：两个可能位置上的 .md 文件、索引行、检索词与权重，以及版本历史。
   *
   * 先删文件。若进程在 unlink 与删行之间死掉，下一次 syncFromFiles() 会看到没有文件的
   * 行并把它折成归档条目——可恢复。反过来做，遗留的 .md 会在删除已被记录之后被当成新
   * 记忆重新加入。调用方不会跨这次调用留下暂存变更：MemoryGovernance 在真正删除之前会
   * 恢复所有待处理变更。
   */
  async remove(id: string): Promise<MemoryEntry | undefined> {
    const entry = await this.get(id);
    if (entry === undefined) return undefined;
    for (const path of [this.memoryPath(id, "active"), this.memoryPath(id, "archived")]) {
      try {
        await unlink(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    this.#db.exec("BEGIN");
    try {
      // A staged mutation carries the memory id inside its JSON, not in a
      // column, so the rows are matched by parsing them. Governance resolves
      // every pending mutation before it deletes, but a direct store caller
      // must not leave one that a later recovery would replay into a new row.
      // 暂存变更把记忆 id 放在 JSON 里而不是列里，因此逐行解析匹配。治理层在删除前会先
      // 解决所有待处理变更，但直接的 Store 调用方不能留下一条日后被恢复重放成新行的记录。
      for (const row of this.#db.prepare("SELECT id, entry FROM memory_mutations").all() as Array<{ id: string; entry: string }>) {
        let staged: unknown;
        try {
          staged = JSON.parse(row.entry);
        } catch {
          continue;
        }
        if ((staged as { entry?: { id?: unknown } }).entry?.id === id) this.#db.prepare("DELETE FROM memory_mutations WHERE id = ?").run(row.id);
      }
      this.#db.prepare("DELETE FROM memory_terms WHERE memory_id = ?").run(id);
      this.#db.prepare("DELETE FROM memory_term_weights WHERE memory_id = ?").run(id);
      this.#db.prepare("DELETE FROM memory_versions WHERE memory_id = ?").run(id);
      this.#db.prepare("DELETE FROM memory_semantic_vectors WHERE memory_id = ?").run(id);
      this.#db.prepare("DELETE FROM memory_semantic_context_vectors WHERE memory_id = ?").run(id);
      this.#db.prepare("DELETE FROM memories WHERE id = ?").run(id);
      this.#semanticRevision += 1;
      this.#semanticCache = undefined;
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
    return entry;
  }

  /** Moves expired memories to archived and returns their ids. 把过期记忆归档并返回其 id。 */
  async expireDue(): Promise<string[]> {
    const now = new Date().toISOString();
    const rows = this.#db.prepare("SELECT id FROM memories WHERE status = 'active' AND expires_at IS NOT NULL AND expires_at <= ?").all(now);
    const ids = rows.map((row) => (row as { id: string }).id);
    for (const id of ids) await this.archive(id);
    return ids;
  }

  /**
   * Folds owner edits made directly to the .md files back into the index.
   * Files present on disk but missing from the index are committed as
   * hand-authored memories; deleted files are archived.
   * 把所有者直接编辑 .md 文件的改动同步回索引：磁盘上有而索引里没有的文件按手写记忆
   * 提交；被删除的文件归档。
   */
  async syncFromFiles(apply: (entry: MemoryEntry, action: "added" | "updated" | "archived") => Promise<void> = async (entry) => this.writeEntry(entry)): Promise<{ added: number; archived: number; updated: number }> {
    await mkdir(this.#contentDirectory, { recursive: true });
    const archivedDirectory = join(this.#contentDirectory, "archived");
    const seen = new Set<string>();
    const counters = { added: 0, archived: 0, updated: 0 };

    const scan = async (directory: string, status: MemoryStatus): Promise<void> => {
      let entries;
      try {
        entries = await readdir(directory, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
        const path = join(directory, entry.name);
        const parsed = parseMemoryFile(await readFile(path, "utf8"));
        if (parsed === undefined) continue;
        const id = entry.name.replace(/\.md$/, "");
        seen.add(id);
        const existing = await this.get(id);
        if (existing === undefined) {
          await apply({
            ...parsed,
            id,
            status,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            accessCount: 0,
          }, "added");
          counters.added += 1;
        } else if (existing.summary !== parsed.summary || existing.content !== parsed.content || existing.status !== status) {
          await apply({ ...existing, ...parsed, id, status, updatedAt: new Date().toISOString() }, "updated");
          counters.updated += 1;
        }
      }
    };

    await scan(this.#contentDirectory, "active");
    await scan(archivedDirectory, "archived");

    const known = await this.list();
    for (const entry of known) {
      if (!seen.has(entry.id) && entry.status === "active") {
        await apply(await this.prepareUpdate(entry.id, { status: "archived" }), "archived");
        counters.archived += 1;
      }
    }
    return counters;
  }

  async stats(): Promise<{ active: number; archived: number; total: number }> {
    const rows = this.#db.prepare("SELECT status, COUNT(*) AS count FROM memories GROUP BY status").all() as Array<{ status: string; count: number }>;
    const active = rows.find((row) => row.status === "active")?.count ?? 0;
    const archived = rows.find((row) => row.status === "archived")?.count ?? 0;
    return { active, archived, total: active + archived };
  }

  /** Versions of one memory, newest first. 某条记忆的版本，最新在前。 */
  versionsOf(id: string): MemoryVersion[] {
    return versionsOf(this.#db, id);
  }

  /** The state an undo of the latest change would restore, if any. 撤销最近一次变更会恢复的状态，若存在。 */
  undoVersionOf(id: string): MemoryVersion | undefined {
    return undoVersionOf(this.#db, id);
  }

  /** Marks a version as restored, so the next undo steps one change further back. 标记某版本已被恢复，使下一次撤销再往前回退一次变更。 */
  consumeVersion(id: string): void {
    consumeVersion(this.#db, id);
  }

  /** Marks the version written by a journaled change as restored; used for the undo's own row. 把某次已入账变更写下的版本标记为已恢复；用于撤销自身那行。 */
  consumeVersionOfSequence(sequence: number): void {
    consumeVersionOfSequence(this.#db, sequence);
  }

  private async requireEntry(id: string): Promise<MemoryEntry> {
    const entry = await this.get(id);
    if (entry === undefined) throw new Error(`Memory ${id} does not exist.`);
    return entry;
  }

  private memoryPath(id: string, status: MemoryStatus): string {
    return join(this.#contentDirectory, ...(status === "archived" ? ["archived"] : []), `${id}.md`);
  }

  private async writeEntry(
    entry: MemoryEntry,
    sourceStatus?: MemoryStatus,
    version?: { change: string; entryBefore: MemoryEntry; sequence?: number },
    semanticFactKeys?: readonly string[],
  ): Promise<void> {
    const archived = entry.status === "archived";
    const directory = archived ? join(this.#contentDirectory, "archived") : this.#contentDirectory;
    await mkdir(directory, { recursive: true });
    const target = join(directory, `${entry.id}.md`);
    const existing = this.#db.prepare("SELECT status FROM memories WHERE id = ?").get(entry.id) as { status: MemoryStatus } | undefined;
    const oldStatus = sourceStatus ?? existing?.status;
    const previous = oldStatus === undefined || oldStatus === entry.status ? undefined : this.memoryPath(entry.id, oldStatus);
    const temporary = `${target}.${randomUUID()}.tmp`;
    await writeFile(temporary, renderMemoryFile(entry), "utf8");
    try {
      await rename(temporary, target);
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      throw error;
    }

    const terms = tokenize(`${entry.summary} ${entry.content}`);
    // One transaction per commit, not one per term: without it every indexed
    // term becomes its own fsync, and committing a memory with a few hundred
    // terms turns into a few hundred disk flushes. (Bulk benchmark ingestion
    // made this visible; owners hit it every time a batch is promoted.)
    // 每次提交一个事务，而不是每个词一个事务：否则每个索引词都是一次独立 fsync，
    // 提交一条几百词的记忆就变成几百次磁盘刷写。（基准的批量写入暴露了这一点；所有者
    // 每次批量提升记忆时都会撞上它。）
    this.#db.exec("BEGIN");
    try {
      this.#db.prepare("DELETE FROM memory_terms WHERE memory_id = ?").run(entry.id);
      const insertTerm = this.#db.prepare("INSERT OR IGNORE INTO memory_terms (memory_id, term) VALUES (?, ?)");
      for (const term of terms) insertTerm.run(entry.id, term);
      this.#db.prepare("DELETE FROM memory_term_weights WHERE memory_id = ?").run(entry.id);
      const insertWeight = this.#db.prepare("INSERT INTO memory_term_weights (memory_id, term, weight) VALUES (?, ?, ?)");
      for (const [term, weight] of termWeights(entry.summary, entry.content)) insertWeight.run(entry.id, term, weight);
      // Derived fact keys are a rebuildable sidecar tied to this memory's
      // current content; every rewrite replaces or clears them.
      // 派生事实键是与当前记忆正文绑定的可重建旁路；每次重写都替换或清空。
      this.#db.prepare("DELETE FROM memory_semantic_fact_keys WHERE memory_id = ?").run(entry.id);
      this.#db.prepare("DELETE FROM memory_semantic_fact_vectors WHERE memory_id = ?").run(entry.id);
      const insertFactKey = this.#db.prepare("INSERT OR REPLACE INTO memory_semantic_fact_keys (memory_id, fact_hash, fact_text) VALUES (?, ?, ?)");
      for (const factText of normalizeSemanticFactKeys(semanticFactKeys)) {
        const factHash = createHash("sha256").update(factText).digest("hex");
        insertFactKey.run(entry.id, factHash, factText);
      }

      this.#db.prepare(`
        INSERT INTO memories (id, type, status, confidence, sensitivity, source_run_id, source_evidence_ids,
          summary, content, content_path, created_at, updated_at, expires_at, valid_from, recorded_at, superseded_by, unresolved, speaker,
          access_count, last_accessed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (id) DO UPDATE SET
          type = excluded.type, status = excluded.status, confidence = excluded.confidence,
          sensitivity = excluded.sensitivity, source_run_id = excluded.source_run_id,
          source_evidence_ids = excluded.source_evidence_ids, summary = excluded.summary,
          content = excluded.content, content_path = excluded.content_path, updated_at = excluded.updated_at,
          expires_at = excluded.expires_at, valid_from = excluded.valid_from, recorded_at = excluded.recorded_at,
          superseded_by = excluded.superseded_by, unresolved = excluded.unresolved, speaker = excluded.speaker
      `).run(
        entry.id, entry.type, entry.status, entry.confidence, entry.sensitivity,
        entry.sourceRunId ?? null, JSON.stringify(entry.sourceEvidenceIds),
        entry.summary, entry.content, `${entry.id}.md`, entry.createdAt, entry.updatedAt,
        entry.expiresAt ?? null, entry.validFrom ?? null, entry.recordedAt ?? entry.updatedAt,
        entry.supersededBy ?? null, entry.unresolved === true ? 1 : 0, entry.speaker ?? null,
        entry.accessCount, entry.lastAccessedAt ?? null,
      );
      // The version row lands in the same transaction as the entry it
      // precedes: a failed change cannot leave a version claiming a state that
      // never existed, and a successful one cannot forget what it replaced.
      // 版本行与它所记录的那次变更在同一事务中落地：失败的变更不会留下宣称从未存在过的状态的版本，
      // 成功的变更也不会忘记它替换掉了什么。
      if (version !== undefined) {
        recordVersion(this.#db, { entryBefore: version.entryBefore, change: version.change, ...(version.sequence === undefined ? {} : { sequence: version.sequence }) });
      }
      this.#db.exec("COMMIT");
      this.#semanticRevision += 1;
      this.#semanticCache = undefined;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
    if (previous !== undefined) {
      await unlink(previous).catch((error: unknown) => {
        if (!isMissingMemoryFile(error)) throw error;
      });
    }
  }

  private async touch(id: string): Promise<void> {
    this.#db.prepare(`
      UPDATE memories SET access_count = access_count + 1, last_accessed_at = ?
      WHERE id = ?
    `).run(new Date().toISOString(), id);
  }

  private rowToEntry(row: Record<string, unknown>): MemoryEntry {
    return {
      id: String(row.id),
      type: row.type as MemoryType,
      status: row.status as MemoryStatus,
      confidence: row.confidence as MemoryConfidence,
      sensitivity: row.sensitivity as MemorySensitivity,
      ...(row.source_run_id == null ? {} : { sourceRunId: String(row.source_run_id) }),
      ...(row.speaker == null || String(row.speaker).trim().length === 0 ? {} : { speaker: String(row.speaker) }),
      sourceEvidenceIds: JSON.parse(String(row.source_evidence_ids)) as string[],
      summary: String(row.summary),
      content: String(row.content),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      ...(row.expires_at == null ? {} : { expiresAt: String(row.expires_at) }),
      ...(row.valid_from == null ? {} : { validFrom: String(row.valid_from) }),
      recordedAt: row.recorded_at == null ? String(row.updated_at) : String(row.recorded_at),
      ...(row.superseded_by == null ? {} : { supersededBy: String(row.superseded_by) }),
      ...(Number(row.unresolved ?? 0) === 1 ? { unresolved: true } : {}),
      accessCount: Number(row.access_count),
      ...(row.last_accessed_at == null ? {} : { lastAccessedAt: String(row.last_accessed_at) }),
    };
  }
}

/**
 * Idempotently adds bitemporal columns to a `memories` table created by an
 * older build. Legacy rows have NULL `recorded_at`; `rowToEntry` reads that as
 * `updated_at` so existing memories stay known from when they were written.
 * 幂等地为旧构建创建的 `memories` 表补齐双时间列。旧数据行的 `recorded_at` 为 NULL；
 * `rowToEntry` 将其按 `updated_at` 读取，使既有记忆从写入时刻起算已知。
 */
function migrateTemporalColumns(db: DatabaseSync): void {
  const columns = new Set((db.prepare("PRAGMA table_info(memories)").all() as Array<{ name: string }>).map((column) => column.name));
  if (!columns.has("valid_from")) db.exec("ALTER TABLE memories ADD COLUMN valid_from TEXT");
  if (!columns.has("recorded_at")) db.exec("ALTER TABLE memories ADD COLUMN recorded_at TEXT");
  if (!columns.has("superseded_by")) db.exec("ALTER TABLE memories ADD COLUMN superseded_by TEXT");
  if (!columns.has("unresolved")) db.exec("ALTER TABLE memories ADD COLUMN unresolved INTEGER NOT NULL DEFAULT 0");
  if (!columns.has("speaker")) db.exec("ALTER TABLE memories ADD COLUMN speaker TEXT");
}

/**
 * Local term weights (sublinear tf over the memory's own text, plus the type as
 * a prior). Document frequency is applied at query time over the whole library,
 * so the index does not need to be rewritten when other memories change.
 * 局部词权重（对记忆自身文本做次线性词频，并把类型作为先验）。文档频率在查询时对整个库计算，
 * 因此其他记忆变化时不必重写索引。
 */
function termWeights(summary: string, content: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const term of tokenize(`${summary} ${summary} ${content}`)) counts.set(term, (counts.get(term) ?? 0) + 1);
  const weights = new Map<string, number>();
  for (const [term, count] of counts) weights.set(term, 1 + Math.log(count));
  return weights;
}

function readOptionalFile(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error: unknown) {
    if (isMissingMemoryFile(error)) return undefined;
    throw error;
  }
}

function isMissingMemoryFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR");
}

function hashOptional(value: string | undefined): string | null {
  return value === undefined ? null : createHash("sha256").update(value).digest("hex");
}

/** Renders an entry as a front-matter markdown file. 把条目渲染成带 front matter 的 Markdown 文件。 */
export function renderMemoryFile(entry: MemoryEntry): string {
  // The summary is always the first body line; a content identical to it is
  // not written twice. A promoted memory's content is its provenance line, so
  // the file reads summary → source, not summary → summary → source.
  // 摘要始终是正文首行；与摘要相同的正文不会写第二遍。被提升记忆的正文是来源行，因此
  // 文件读起来是“摘要 → 来源”，而不是“摘要 → 摘要 → 来源”。
  const body = entry.content.trim();
  return [
    "---",
    `id: ${entry.id}`,
    `type: ${entry.type}`,
    `status: ${entry.status}`,
    `confidence: ${entry.confidence}`,
    `sensitivity: ${entry.sensitivity}`,
    ...(entry.sourceRunId === undefined ? [] : [`sourceRunId: ${entry.sourceRunId}`]),
    `sourceEvidenceIds: ${JSON.stringify(entry.sourceEvidenceIds)}`,
    ...(entry.speaker === undefined ? [] : [`speaker: ${entry.speaker}`]),
    `createdAt: ${entry.createdAt}`,
    `updatedAt: ${entry.updatedAt}`,
    ...(entry.expiresAt === undefined ? [] : [`expiresAt: ${entry.expiresAt}`]),
    ...(entry.validFrom === undefined ? [] : [`validFrom: ${entry.validFrom}`]),
    ...(entry.recordedAt === undefined ? [] : [`recordedAt: ${entry.recordedAt}`]),
    ...(entry.supersededBy === undefined ? [] : [`supersededBy: ${entry.supersededBy}`]),
    ...(entry.unresolved === true ? ["unresolved: true"] : []),
    `accessCount: ${entry.accessCount}`,
    "---",
    entry.summary,
    ...(body.length === 0 || body === entry.summary.trim() ? [] : ["", body]),
  ].join("\n");
}

/** Parses the front-matter subset used by memory files. 解析记忆文件使用的 front matter 子集。 */
export function parseMemoryFile(source: string): Omit<MemoryEntry, "id" | "accessCount" | "createdAt" | "updatedAt" | "lastAccessedAt"> | undefined {
  // Windows editors save CRLF. A memory the owner edited in Notepad must not be
  // silently ignored because of line endings.
  // Windows 编辑器保存的是 CRLF。所有者用记事本改过的记忆，不能因为换行符就被静默忽略。
  const normalized = source.replace(/\r\n/g, "\n");
  const match = normalized.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (match === null) return undefined;
  const fields = new Map<string, string>();
  for (const line of match[1]!.split("\n")) {
    const separator = line.indexOf(":");
    if (separator <= 0) continue;
    fields.set(line.slice(0, separator).trim(), line.slice(separator + 1).trim());
  }
  const type = fields.get("type");
  const confidence = fields.get("confidence");
  const sensitivity = fields.get("sensitivity");
  if (type === undefined || confidence === undefined || sensitivity === undefined) return undefined;
  const body = match[2]!.trim();
  const lines = body.split("\n");
  const summary = lines[0]?.trim() ?? "";
  const content = lines.slice(1).join("\n").trim();
  const expiresAt = fields.get("expiresAt");
  const validFrom = fields.get("validFrom");
  const recordedAt = fields.get("recordedAt");
  const supersededBy = fields.get("supersededBy");
  return {
    type: type as MemoryType,
    status: (fields.get("status") ?? "active") === "archived" ? "archived" : "active",
    confidence: confidence as MemoryConfidence,
    sensitivity: sensitivity as MemorySensitivity,
    ...(fields.get("sourceRunId") === undefined ? {} : { sourceRunId: fields.get("sourceRunId") }),
    ...(fields.get("speaker") === undefined || fields.get("speaker") === "" ? {} : { speaker: fields.get("speaker") }),
    sourceEvidenceIds: parseIds(fields.get("sourceEvidenceIds")),
    summary,
    content: content.length === 0 ? summary : content,
    ...(expiresAt === undefined ? {} : { expiresAt }),
    ...(validFrom === undefined ? {} : { validFrom }),
    ...(recordedAt === undefined ? {} : { recordedAt }),
    ...(supersededBy === undefined ? {} : { supersededBy }),
    ...(fields.get("unresolved") === "true" ? { unresolved: true } : {}),
  };
}

function parseIds(value: string | undefined): string[] {
  if (value === undefined || value.trim().length === 0) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function normalizeSemanticFactKeys(keys: readonly string[] | undefined): string[] {
  if (keys === undefined) return [];
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const raw of keys) {
    const text = raw.replace(/\s+/gu, " ").trim().slice(0, 1000);
    if (text.length < 3 || seen.has(text)) continue;
    seen.add(text);
    normalized.push(text);
    if (normalized.length >= SEMANTIC_MAX_FACT_KEYS) break;
  }
  return normalized;
}

/**
 * The Kernel's recall port, backed by the governed store.
 *
 * Only promoted memories are here: a mined candidate stays a candidate until
 * the owner promotes it, so nothing reaches a worker that the owner has not
 * accepted. That is the whole point of governance — a second, ungoverned
 * store that also feeds recall would quietly undo it.
 *
 * Kernel 的召回端口，由受治理的 Store 支撑。
 *
 * 这里只有已提升的记忆：提炼出的候选在所有者提升之前一直只是候选，因此不会有任何
 * 未经所有者接受的内容到达 Worker。这正是治理的全部意义——另一个不受治理、却同样
 * 供给召回的 Store，会悄悄把它抵消掉。
 */
export class GovernedMemorySource {
  readonly #dataDirectory: string;
  readonly #maxResults: number;
  readonly #journal?: JournalStore;
  readonly #expandVariants: boolean;
  readonly #minRatio?: number;

  constructor(dataDirectory: string, maxResults = 4, journal?: JournalStore, expandVariants = false, minRatio?: number) {
    this.#dataDirectory = dataDirectory;
    this.#maxResults = maxResults;
    this.#journal = journal;
    this.#expandVariants = expandVariants;
    this.#minRatio = minRatio;
  }

  /**
   * Opens the index for the length of one recall. Recall happens once per
   * dispatch, so a short-lived connection costs nothing measurable and keeps
   * the Kernel from holding a database handle for the life of the process —
   * a handle that would block the owner from moving or deleting their own
   * clone home.
   * 只在一次召回期间打开索引。每次派发才召回一次，因此短连接的开销可以忽略，同时
   * 避免 Kernel 在整个进程生命周期里握着数据库句柄——那样会妨碍所有者移动或删除
   * 自己的 clone home。
   */
  async recall(query: string, _runId: string): Promise<Array<{ memory: MemoryEntry; score: number; matchedTerms: string[] }>> {
    const semanticReranker = await getDefaultSemanticReranker();
    const store = new MdMemoryStore({
      dataDirectory: this.#dataDirectory,
      ...(semanticReranker === null ? {} : { semanticReranker }),
    });
    const { MemoryGovernance } = await import("./memory-governance.ts");
    const ownedJournal = this.#journal === undefined
      ? (await import("../core/sqlite-journal.ts")).createJournalStore(this.#dataDirectory)
      : undefined;
    const governance = new MemoryGovernance({ store, journal: this.#journal ?? ownedJournal! });
    try {
      const matches = await governance.recall(query, {
        maxResults: this.#maxResults,
        expandVariants: this.#expandVariants,
        ...(this.#minRatio === undefined ? {} : { minRatio: this.#minRatio }),
      });
      // The whole entry crosses the boundary, not just its id and summary: the
      // context builder classifies by `type`, orders supersedes by `createdAt`
      // and drops `secret` by `sensitivity`. Narrowing it here is why every
      // recalled memory used to land in one class.
      // 整条记录越界，而不只是 id 与摘要：上下文构建器按 `type` 分类、按 `createdAt` 排序
      // 取代关系、按 `sensitivity` 丢弃 `secret`。在这里收窄，正是所有召回记忆都落入同一类别的
      // 原因。
      return matches.map((match) => ({
        memory: match.entry,
        score: match.score,
        matchedTerms: match.matchedTerms,
      }));
    } finally {
      await governance.close();
      (ownedJournal as { close?: () => void } | undefined)?.close?.();
    }
  }

  /**
   * Active memories the owner wrote by hand, newest first. They are standing
   * context: a note the owner wrote once should not depend on a future query
   * sharing a word with it. Secret entries never cross this boundary.
   * 所有者手写的活跃记忆，新的在前。它们是常驻上下文：所有者写过一次的便签不应依赖未来
   * 查询恰好共享某个词。机密条目永不越过这个边界。
   */
  async ownerAuthored(max = 5): Promise<MemoryEntry[]> {
    const store = new MdMemoryStore({ dataDirectory: this.#dataDirectory });
    try {
      const entries = await store.list({ status: "active" });
      return entries
        .filter((entry) => entry.sourceRunId === "owner" && entry.sensitivity !== "secret")
        .slice(0, Math.max(1, max));
    } finally {
      await store.close();
    }
  }
}

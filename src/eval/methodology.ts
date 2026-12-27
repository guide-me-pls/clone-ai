/**
 * Eval-asset methodology audit.
 *
 * This module checks the quality of the cases and datasets that make up a
 * benchmark, rather than the quality of an agent's answers. It tolerates the
 * repository's different manifest shapes (tasks, cases, probes, scenarios and
 * bare arrays), derives useful metadata from each shape, and separates hard
 * contract errors from advisory methodology warnings.
 *
 * 评测资产方法论审计。
 *
 * 本模块检查构成基准的用例与数据集质量，而不是 Agent 回答的质量。它兼容仓库中不同的
 * manifest 形态（tasks、cases、probes、scenarios 以及裸数组），从每种形态中推导有用的
 * 元数据，并把硬性契约错误与方法论建议警告分开。
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative, resolve, sep } from "node:path";

export const FINDING_SEVERITIES = ["error", "warn", "info"] as const;
export type FindingSeverity = (typeof FINDING_SEVERITIES)[number];

export const BUCKETS = ["positive", "negative", "boundary"] as const;
export type Bucket = (typeof BUCKETS)[number];

export const DIFFICULTIES = ["L1", "L2", "L3", "L4", "L5"] as const;
export type Difficulty = (typeof DIFFICULTIES)[number];

export type CountTier = "below-smoke" | "smoke" | "regression" | "gate";

export const COUNT_THRESHOLDS = {
  smoke: 30,
  regression: 100,
  gate: 300,
} as const;

export const BUCKET_TARGET_SHARES = {
  positive: 0.5,
  negative: 0.3,
  boundary: 0.2,
} as const;

export const BUCKET_BALANCE_TOLERANCE = 0.1;
export const BUCKET_BALANCE_MIN_CASES = 10;
export const NEAR_DUPLICATE_GRAM_SIZE = 8;
export const NEAR_DUPLICATE_THRESHOLD = 0.6;

/**
 * Pinned contamination corpus version. The corpus is intentionally small and
 * stable: it pins canonical public-benchmark prompt shapes that must not leak
 * into Clone AI eval prompts. Bump the version when entries change.
 *
 * 固定的污染语料版本。语料刻意保持小而稳定：它固定了公共基准的典型 Prompt 形态，
 * 这些形态不得泄漏进 Clone AI 的评测 Prompt。条目变化时提升版本号。
 */
export const CONTAMINATION_CORPUS_VERSION = "2026-12-22.1";

export interface ContaminationCorpusEntry {
  id: string;
  source: string;
  prompt: string;
}

/**
 * Canonical public-benchmark prompt shapes used for 8-gram contamination
 * review. These are generic templates, not vendored benchmark data.
 *
 * 用于 8-gram 污染复核的公共基准典型 Prompt 形态。它们是通用模板，不是随库分发的
 * 基准数据。
 */
export const CONTAMINATION_CORPUS: readonly ContaminationCorpusEntry[] = Object.freeze([
  {
    id: "swe-bench-issue",
    source: "SWE-bench / SWE-bench-Live",
    prompt:
      "Resolve the issue described below by editing the repository. Run the relevant tests and make sure the failing tests pass without breaking existing behavior.",
  },
  {
    id: "locomo-qa",
    source: "LoCoMo",
    prompt:
      "Given the conversation history between the two speakers, answer the following question about their personal lives and past events.",
  },
  {
    id: "longmemeval-qa",
    source: "LongMemEval",
    prompt:
      "Answer the question about the user's long-term conversation history using only the provided sessions and memory evidence.",
  },
  {
    id: "osworld-desktop",
    source: "OSWorld / OSWorld-G",
    prompt:
      "You are operating a desktop computer through the graphical user interface. Complete the following task using the available mouse and keyboard controls.",
  },
  {
    id: "webarena-browse",
    source: "WebArena / BrowseComp",
    prompt:
      "Use the web browser to find the current information requested and report the final answer with its source URL.",
  },
  {
    id: "workspace-bench",
    source: "Workspace-Bench",
    prompt:
      "Complete the owner request inside the provided workspace and leave the required deliverables in the correct files.",
  },
  {
    id: "humaneval-function",
    source: "HumanEval / MBPP",
    prompt:
      "Write a Python function that satisfies the following signature and docstring, including all edge cases described in the examples.",
  },
  {
    id: "gsm8k-math",
    source: "GSM8K / MATH",
    prompt:
      "Solve the following math word problem step by step and give the final numeric answer.",
  },
  {
    id: "mmlu-choice",
    source: "MMLU",
    prompt:
      "Answer the following multiple choice question by selecting the single best option from the choices provided.",
  },
  {
    id: "terminal-bench",
    source: "Terminal-Bench",
    prompt:
      "Complete the terminal task in the container using the available shell commands and verify the required files and outputs.",
  },
]);

/** SHA-256 pin over the canonical JSON of the contamination corpus. 污染语料规范 JSON 的 SHA-256 固定值。 */
export const CONTAMINATION_CORPUS_SHA256 = createHash("sha256")
  .update(JSON.stringify(CONTAMINATION_CORPUS))
  .digest("hex");

/**
 * Public benchmark names that must not appear in eval prompts, especially when
 * web tools are enabled and a model could retrieve published answers.
 *
 * 不得出现在评测 Prompt 中的公共基准名称，尤其是启用 Web 工具、模型可能检索到公开答案时。
 */
export const BENCHMARK_NAME_BLOCKLIST: readonly string[] = Object.freeze([
  "swe-bench",
  "swe-bench-live",
  "swe-bench pro",
  "swe-lancer",
  "locomo",
  "longmemeval",
  "osworld",
  "osworld-g",
  "workspace-bench",
  "webarena",
  "gaia",
  "mmlu",
  "humaneval",
  "mbpp",
  "gsm8k",
  "math500",
  "aime",
  "terminal-bench",
  "tau-bench",
  "livecodebench",
  "aider polyglot",
  "browsecomp",
  "assistantbench",
  "bfcl",
  "scicode",
  "arc-agi",
  "bigcodebench",
  "ds-1000",
  "repo-bench",
  "commit0",
  "swe-gym",
  "r2e",
  "swe-smith",
]);

export const HOLDOUT_PROOF_REQUIRED_FIELDS = [
  "datasetSha256",
  "sealedAtMs (or window.startMs for time_fresh)",
  "selectionCutoffMs",
  "evaluationCohortSha256",
  "optimizerExposure.candidateSelection",
  "optimizerExposure.rubricSelection",
  "source",
  "owner",
] as const;

const CASE_COLLECTION_KEYS = ["cases", "tasks", "probes", "scenarios", "items", "examples", "samples"] as const;
const PROMPT_FIELDS = ["prompt", "input", "instruction", "question", "request", "objective", "task", "summary", "userPrompt", "user_input"] as const;
const EXPECTED_FIELDS = [
  "expected",
  "expect",
  "expectedVerdict",
  "expectedOutcome",
  "checks",
  "check",
  "must",
  "mustInclude",
  "mustIncludeAny",
  "mustExclude",
  "mustAppearInOrder",
  "bbox",
  "reference",
  "cases",
  "controlPass",
  "guard",
  "forbidden",
  "rubric",
] as const;
const PROVENANCE_FIELDS = ["source", "provenance", "origin", "derivedFrom"] as const;

export interface AuditFinding {
  severity: FindingSeverity;
  file: string;
  caseId?: string;
  rule: string;
  message: string;
}

export interface BucketDistribution {
  positive: number;
  negative: number;
  boundary: number;
  missing: number;
  invalid: number;
}

export interface DifficultyDistribution {
  L1: number;
  L2: number;
  L3: number;
  L4: number;
  L5: number;
  missing: number;
  invalid: number;
}

export interface FixedRotatingSummary {
  declared: boolean;
  fixed: number | null;
  rotating: number | null;
  source: "dataset" | "cases" | "none";
}

export interface HoldoutSummary {
  required: boolean;
  proofPresent: boolean;
  valid: boolean | null;
  missingFields: string[];
  issues: string[];
}

export interface HoldoutProofValidation {
  valid: boolean;
  kind: "sealed" | "time_fresh" | null;
  missingFields: string[];
  issues: string[];
  datasetSha256: string | null;
  evaluationCohortSha256: string | null;
  selectionCutoffMs: number | null;
  sealedAtMs: number | null;
  windowStartMs: number | null;
  candidateSelection: string | null;
  rubricSelection: string | null;
}

export interface HoldoutProofValidationOptions {
  datasetVersion?: string | null;
  datasetSha256?: string | null;
}

export interface ExposureCorpusEntry {
  file: string;
  caseId?: string;
  prompt: string;
}

export interface AuditManifestOptions {
  contaminationCorpus?: readonly ContaminationCorpusEntry[];
  exposureCorpus?: readonly ExposureCorpusEntry[];
  holdout?: boolean;
  releaseGated?: boolean;
  declaredCaseCount?: number;
  proofOnly?: boolean;
  externalData?: boolean;
}

export interface AuditManifestsOptions {
  contaminationCorpus?: readonly ContaminationCorpusEntry[];
  exposureCorpus?: readonly ExposureCorpusEntry[];
}

export interface SuiteRegistryEntry {
  file: string;
  kind: "module" | "json" | "declared";
  name: string;
  version: string | null;
  split: string | null;
  source: string;
  holdout?: boolean;
  releaseGated?: boolean;
  proofOnly?: boolean;
  declaredCaseCount?: number;
  externalData?: boolean;
  extract?: (loaded: unknown) => unknown[];
}

export interface DatasetSummary {
  file: string;
  name: string | null;
  version: string | null;
  split: string | null;
  source: string | null;
  collection: string | null;
  caseCount: number;
  buckets: BucketDistribution;
  difficulties: DifficultyDistribution;
  duplicatePromptPairs: number;
  nearDuplicatePairs: number;
  fixedRotating: FixedRotatingSummary;
  countTier: CountTier;
  holdout: HoldoutSummary;
  parseError?: string;
  loadError?: string;
}

export interface ManifestAudit {
  dataset: DatasetSummary;
  findings: AuditFinding[];
}

export interface ManifestInput {
  file: string;
  data?: unknown;
  parseError?: string;
  loadError?: string;
  options?: AuditManifestOptions;
}

export interface MethodologySummary {
  files: number;
  datasets: number;
  metadataOnlyFiles: number;
  cases: number;
  findings: number;
  errors: number;
  warnings: number;
  infos: number;
  contaminationCorpusVersion: string;
  contaminationCorpusSha256: string;
  contaminationCorpusEntries: number;
}

export interface MethodologyAudit {
  findings: AuditFinding[];
  datasets: DatasetSummary[];
  summary: MethodologySummary;
  contaminationCorpus: {
    version: string;
    sha256: string;
    entries: number;
  };
}

interface CaseRecord {
  index: number;
  caseId?: string;
  prompt: string | null;
  normalizedPrompt: string | null;
  shingles: Set<string>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function isMeaningful(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (isRecord(value)) return Object.keys(value).length > 0;
  return true;
}

function firstMeaningful(record: Record<string, unknown>, fields: readonly string[]): unknown {
  for (const field of fields) {
    if (hasOwn(record, field) && isMeaningful(record[field])) return record[field];
  }
  return undefined;
}

function stringValue(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function firstString(record: Record<string, unknown> | null, fields: readonly string[]): string | null {
  if (record === null) return null;
  for (const field of fields) {
    const value = stringValue(record[field]);
    if (value !== null) return value;
  }
  return null;
}

function comparableText(value: unknown): string | null {
  if (typeof value === "string") return stringValue(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value) && value.length > 0) {
    const parts = value.map((entry) => comparableText(entry)).filter((entry): entry is string => entry !== null);
    return parts.length > 0 ? parts.join("\n") : null;
  }
  if (isRecord(value) && Object.keys(value).length > 0) return JSON.stringify(value);
  return null;
}

function summarizeSource(value: unknown): string | null {
  if (typeof value === "string") return stringValue(value);
  if (isRecord(value) && Object.keys(value).length > 0) return JSON.stringify(value);
  return null;
}

function metadataRecord(data: unknown): Record<string, unknown> | null {
  if (!isRecord(data)) return null;
  if (isRecord(data.metadata)) return { ...data.metadata, ...data };
  return data;
}

function datasetMetadataField(
  data: unknown,
  fields: readonly string[],
): string | null {
  const top = metadataRecord(data);
  if (top === null) return null;
  const direct = firstString(top, fields);
  if (direct !== null) return direct;
  if (isRecord(top.dataset)) {
    const nested = firstString(top.dataset, fields);
    if (nested !== null) return nested;
  }
  return null;
}

function collectCases(data: unknown): { collection: string | null; cases: unknown[] } {
  if (Array.isArray(data)) return { collection: "$", cases: data };
  if (!isRecord(data)) return { collection: null, cases: [] };
  const found: Array<{ key: string; entries: unknown[] }> = [];
  for (const key of CASE_COLLECTION_KEYS) {
    if (Array.isArray(data[key])) found.push({ key, entries: data[key] as unknown[] });
  }
  if (found.length === 0) return { collection: null, cases: [] };
  return {
    collection: found.map((entry) => entry.key).join("+"),
    cases: found.flatMap((entry) => entry.entries),
  };
}

function extractPrompt(value: unknown): string | null {
  if (!isRecord(value)) return null;
  for (const field of PROMPT_FIELDS) {
    if (!hasOwn(value, field)) continue;
    const candidate = comparableText(value[field]);
    if (candidate !== null) return candidate;
  }
  if (isRecord(value.step)) {
    const stepPrompt = firstMeaningful(value.step, ["instructions", "instruction", "prompt"]);
    if (stepPrompt !== undefined) {
      const candidate = comparableText(stepPrompt);
      if (candidate !== null) return candidate;
    }
  }
  if (isRecord(value.plan) && Array.isArray(value.plan.steps)) {
    const parts = value.plan.steps
      .map((step) => {
        if (!isRecord(step)) return null;
        return comparableText(firstMeaningful(step, ["instructions", "instruction", "prompt"]));
      })
      .filter((entry): entry is string => entry !== null);
    if (parts.length > 0) return parts.join("\n");
  }
  if (Array.isArray(value.sessions)) {
    const candidate = comparableText(value.sessions);
    if (candidate !== null) return candidate;
  }
  if (Array.isArray(value.messages)) {
    const parts = value.messages
      .map((message) => {
        if (typeof message === "string") return stringValue(message);
        if (!isRecord(message)) return null;
        return comparableText(firstMeaningful(message, ["content", "text", "prompt"]));
      })
      .filter((entry): entry is string => entry !== null);
    if (parts.length > 0) return parts.join("\n");
  }
  return null;
}

function hasExpectedContract(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (firstMeaningful(value, EXPECTED_FIELDS) !== undefined) return true;
  if (isRecord(value.step) && isMeaningful(value.step.acceptanceCriteria)) return true;
  if (isRecord(value.plan) && Array.isArray(value.plan.steps)) {
    return value.plan.steps.some(
      (step) => isRecord(step) && isMeaningful(step.acceptanceCriteria),
    );
  }
  return false;
}

function extractProvenance(value: unknown): unknown {
  if (!isRecord(value)) return undefined;
  return firstMeaningful(value, PROVENANCE_FIELDS);
}

/**
 * Normalize a prompt for exact-duplicate checks: Unicode NFKC, lowercase, and
 * collapsed whitespace. Punctuation is retained because changing punctuation
 * can change an instruction.
 *
 * 为精确去重规范化提示词：Unicode NFKC、转小写并合并空白。保留标点，因为改变标点
 * 可能改变指令含义。
 */
export function normalizePrompt(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
}

/**
 * Convert normalized text into a set of 8-gram shingles over Unicode code
 * points. Code points keep CJK prompts meaningful and avoid splitting surrogate
 * pairs.
 *
 * 把规范化文本转换为基于 Unicode 码点的 8-gram 片段集合。使用码点既能保持中文提示词
 * 有意义，也避免拆开代理对。
 */
export function promptShingles(text: string, size = NEAR_DUPLICATE_GRAM_SIZE): Set<string> {
  const characters = Array.from(text);
  const gramSize = Math.max(1, Math.floor(size));
  if (characters.length === 0) return new Set();
  if (characters.length <= gramSize) return new Set([characters.join("")]);
  const shingles = new Set<string>();
  for (let index = 0; index <= characters.length - gramSize; index += 1) {
    shingles.add(characters.slice(index, index + gramSize).join(""));
  }
  return shingles;
}

/** Jaccard similarity between two shingle sets. 两个片段集合的 Jaccard 相似度。 */
export function jaccardSimilarity(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
  if (left.size === 0 && right.size === 0) return 0;
  let intersection = 0;
  const [smaller, larger] = left.size <= right.size ? [left, right] : [right, left];
  for (const entry of smaller) {
    if (larger.has(entry)) intersection += 1;
  }
  const union = left.size + right.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/** Similarity between two raw prompts after normalization. 两条原始提示词规范化后的相似度。 */
export function promptSimilarity(
  left: string,
  right: string,
  size = NEAR_DUPLICATE_GRAM_SIZE,
): number {
  return jaccardSimilarity(
    promptShingles(normalizePrompt(left), size),
    promptShingles(normalizePrompt(right), size),
  );
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const BENCHMARK_NAME_PATTERNS = BENCHMARK_NAME_BLOCKLIST.map((name) => ({
  name,
  pattern: new RegExp(
    `(^|[^a-z0-9])${name.split(/[\s-]+/).map(escapeRegExp).join("[\\s-]+")}([^a-z0-9]|$)`,
    "i",
  ),
}));

/**
 * Return blocklisted public-benchmark names mentioned by a prompt, keeping
 * the longest match when one name contains another (for example
 * `swe-bench-live` over `swe-bench`).
 *
 * 返回 Prompt 中出现的黑名单公共基准名称；当一个名称包含另一个时保留最长匹配
 * （例如 `swe-bench-live` 优先于 `swe-bench`）。
 */
export function findBenchmarkNameMentions(text: string): string[] {
  const matched = BENCHMARK_NAME_PATTERNS
    .filter((entry) => entry.pattern.test(text))
    .map((entry) => entry.name);
  matched.sort((left, right) => right.length - left.length);
  const result: string[] = [];
  for (const name of matched) {
    const lower = name.toLowerCase();
    if (result.some((longer) => longer.toLowerCase().includes(lower))) continue;
    result.push(name);
  }
  return result;
}

const WEB_ENABLED_PATTERN =
  /(^|[^a-z0-9])(web[- ]?search|search the web|browse the web|browser tool|use the browser|internet|online search|fetch (the )?(url|page)|https?:\/\/|curl|wget)([^a-z0-9]|$)/i;

/**
 * Detect prompts that explicitly enable web, browser or network retrieval.
 * Such runs need the benchmark-name blocklist enforced at runtime.
 *
 * 检测显式启用 Web、浏览器或网络检索的 Prompt。此类运行需要在运行时执行基准名称黑名单。
 */
export function isWebEnabledPrompt(text: string): boolean {
  return WEB_ENABLED_PATTERN.test(text);
}

export interface ContaminationMatch {
  entry: ContaminationCorpusEntry;
  similarity: number;
}

/**
 * Match one prompt against a pinned contamination corpus with normalized
 * 8-gram Jaccard similarity. Returns the best match at or above the review
 * threshold, or null when nothing overlaps.
 *
 * 用规范化 8-gram Jaccard 相似度将一条 Prompt 与固定污染语料匹配。返回达到复核阈值的
 * 最佳匹配；没有重叠时返回 null。
 */
export function matchContaminationCorpus(
  prompt: string,
  corpus: readonly ContaminationCorpusEntry[] = CONTAMINATION_CORPUS,
  threshold = NEAR_DUPLICATE_THRESHOLD,
): ContaminationMatch | null {
  const shingles = promptShingles(normalizePrompt(prompt));
  let best: ContaminationMatch | null = null;
  for (const entry of corpus) {
    const similarity = jaccardSimilarity(shingles, promptShingles(normalizePrompt(entry.prompt)));
    if (similarity >= threshold && (best === null || similarity > best.similarity)) {
      best = { entry, similarity };
    }
  }
  return best;
}

function finiteNumberValue(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function exposureString(value: unknown): string | null {
  return value === "not_exposed" || value === "exposed" ? value : null;
}

/**
 * Validate a Clowder-style holdout proof. Structural and semantic failures
 * are returned as missing fields and issues instead of throwing, so the audit
 * can report them alongside other dataset findings.
 *
 * 校验 Clowder 风格 holdout 证明。结构与语义失败以缺失字段和问题列表返回而不抛错，
 * 便于审计与其他数据集发现一起报告。
 */
export function validateHoldoutProof(
  value: unknown,
  options: HoldoutProofValidationOptions = {},
): HoldoutProofValidation {
  const missingFields: string[] = [];
  const issues: string[] = [];
  if (!isRecord(value)) {
    return {
      valid: false,
      kind: null,
      missingFields: ["holdout"],
      issues: ["holdout proof must be an object"],
      datasetSha256: null,
      evaluationCohortSha256: null,
      selectionCutoffMs: null,
      sealedAtMs: null,
      windowStartMs: null,
      candidateSelection: null,
      rubricSelection: null,
    };
  }
  const kindRaw = value.kind;
  const kind = kindRaw === "sealed" || kindRaw === "time_fresh" ? kindRaw : null;
  if (kind === null) {
    missingFields.push("kind");
    if (kindRaw !== undefined) issues.push("holdout kind must be sealed or time_fresh");
  }
  const source = stringValue(value.source);
  if (source === null) missingFields.push("source");
  const owner = stringValue(value.owner);
  if (owner === null) missingFields.push("owner");
  const datasetSha256 = stringValue(value.datasetSha256);
  if (datasetSha256 === null) missingFields.push("datasetSha256");
  const evaluationCohortSha256 = stringValue(value.evaluationCohortSha256);
  if (evaluationCohortSha256 === null) missingFields.push("evaluationCohortSha256");
  const selectionCutoffMs = finiteNumberValue(value.selectionCutoffMs ?? value.selectionCutoff);
  if (selectionCutoffMs === null) missingFields.push("selectionCutoffMs");
  const sealedAtMs = finiteNumberValue(value.sealedAtMs ?? value.sealedAt);
  const windowRecord = isRecord(value.window) ? value.window : null;
  const windowStartMs = windowRecord === null ? null : finiteNumberValue(windowRecord.startMs ?? windowRecord.start);
  const windowEndMs = windowRecord === null ? null : finiteNumberValue(windowRecord.endMs ?? windowRecord.end);
  if (kind === "sealed" && sealedAtMs === null) missingFields.push("sealedAtMs");
  if (kind === "time_fresh" && windowStartMs === null) missingFields.push("window.startMs");
  const exposureRecord = isRecord(value.optimizerExposure)
    ? value.optimizerExposure
    : isRecord(value.exposure)
      ? value.exposure
      : null;
  const candidateRaw = exposureRecord?.candidateSelection ?? value.candidateSelection;
  const rubricRaw = exposureRecord?.rubricSelection ?? value.rubricSelection;
  const candidateSelection = exposureString(candidateRaw);
  const rubricSelection = exposureString(rubricRaw);
  if (candidateSelection === null) {
    missingFields.push("optimizerExposure.candidateSelection");
    if (candidateRaw !== undefined) {
      issues.push("holdout optimizerExposure.candidateSelection must be not_exposed or exposed");
    }
  }
  if (rubricSelection === null) {
    missingFields.push("optimizerExposure.rubricSelection");
    if (rubricRaw !== undefined) {
      issues.push("holdout optimizerExposure.rubricSelection must be not_exposed or exposed");
    }
  }
  if (datasetSha256 !== null && evaluationCohortSha256 !== null && datasetSha256 === evaluationCohortSha256) {
    issues.push("holdout reuses the evaluation cohort");
  }
  if (
    options.datasetSha256 !== undefined &&
    options.datasetSha256 !== null &&
    datasetSha256 !== null &&
    datasetSha256 !== options.datasetSha256
  ) {
    issues.push("holdout datasetSha256 does not match the dataset datasetSha256");
  }
  if (
    options.datasetVersion !== undefined &&
    options.datasetVersion !== null &&
    /^[a-f0-9]{64}$/i.test(options.datasetVersion) &&
    datasetSha256 !== null &&
    datasetSha256 !== options.datasetVersion
  ) {
    issues.push("holdout datasetSha256 does not match the dataset version");
  }
  if (kind === "sealed" && sealedAtMs !== null && selectionCutoffMs !== null && !(sealedAtMs < selectionCutoffMs)) {
    issues.push("holdout was not sealed before the selection cutoff");
  }
  if (kind === "time_fresh" && windowStartMs !== null && selectionCutoffMs !== null && !(windowStartMs > selectionCutoffMs)) {
    issues.push("holdout is not time-fresh after the selection cutoff");
  }
  if (windowStartMs !== null && windowEndMs !== null && windowEndMs < windowStartMs) {
    issues.push("holdout window.endMs must not precede window.startMs");
  }
  if (candidateSelection === "exposed") issues.push("holdout was exposed to candidate selection");
  if (rubricSelection === "exposed") issues.push("holdout was exposed to rubric selection");
  return {
    valid: missingFields.length === 0 && issues.length === 0,
    kind,
    missingFields,
    issues,
    datasetSha256,
    evaluationCohortSha256,
    selectionCutoffMs,
    sealedAtMs,
    windowStartMs,
    candidateSelection,
    rubricSelection,
  };
}

interface DatasetMetadata {
  name: string | null;
  version: string | null;
  split: string | null;
  source: string | null;
  license: string | null;
  description: string | null;
  shape: string | null;
}

function datasetMetadata(data: unknown): DatasetMetadata {
  return {
    name: datasetMetadataField(data, ["name", "title"]),
    version: datasetMetadataField(data, ["version", "schemaVersion"]),
    split: datasetMetadataField(data, ["split"]),
    source: datasetMetadataField(data, ["source", "provenance", "origin"]),
    license: datasetMetadataField(data, ["license"]),
    description: datasetMetadataField(data, ["description"]),
    shape: datasetMetadataField(data, ["shape"]),
  };
}

function findHoldoutProof(data: unknown): unknown {
  if (!isRecord(data)) return undefined;
  if (hasOwn(data, "holdout") && data.holdout !== undefined) return data.holdout;
  if (hasOwn(data, "holdoutProof") && data.holdoutProof !== undefined) return data.holdoutProof;
  if (isRecord(data.dataset)) {
    if (hasOwn(data.dataset, "holdout") && data.dataset.holdout !== undefined) return data.dataset.holdout;
    if (hasOwn(data.dataset, "holdoutProof") && data.dataset.holdoutProof !== undefined) return data.dataset.holdoutProof;
  }
  return undefined;
}

function topLevelDatasetSha256(data: unknown): string | null {
  if (!isRecord(data)) return null;
  const direct = stringValue(data.datasetSha256);
  if (direct !== null) return direct;
  if (isRecord(data.dataset)) return stringValue(data.dataset.datasetSha256);
  return null;
}

function isHoldoutLikeDataset(
  options: AuditManifestOptions,
  metadata: DatasetMetadata,
): boolean {
  if (options.holdout === true) return true;
  if (options.holdout === false) return false;
  if (metadata.split !== null && /holdout/i.test(metadata.split)) return true;
  if (metadata.name !== null && /holdout/i.test(metadata.name)) return true;
  if (metadata.description !== null && /holdout/i.test(metadata.description)) return true;
  if (metadata.shape !== null && /holdout/i.test(metadata.shape)) return true;
  return false;
}

function isReleaseGatedDataset(
  data: unknown,
  options: AuditManifestOptions,
  metadata: DatasetMetadata,
): boolean {
  if (options.releaseGated === true) return true;
  if (isRecord(data) && data.releaseGate === true) return true;
  if (isRecord(data) && typeof data.kind === "string" && /release|holdout-slice/i.test(data.kind)) return true;
  if (metadata.name !== null && /release/i.test(metadata.name)) return true;
  return false;
}

function emptyHoldoutSummary(): HoldoutSummary {
  return { required: false, proofPresent: false, valid: null, missingFields: [], issues: [] };
}

/** Map a case count to its advisory size tier. 把用例数量映射为建议规模档位。 */
export function countTier(caseCount: number): CountTier {
  if (caseCount >= COUNT_THRESHOLDS.gate) return "gate";
  if (caseCount >= COUNT_THRESHOLDS.regression) return "regression";
  if (caseCount >= COUNT_THRESHOLDS.smoke) return "smoke";
  return "below-smoke";
}

function emptyBuckets(): BucketDistribution {
  return { positive: 0, negative: 0, boundary: 0, missing: 0, invalid: 0 };
}

function emptyDifficulties(): DifficultyDistribution {
  return { L1: 0, L2: 0, L3: 0, L4: 0, L5: 0, missing: 0, invalid: 0 };
}

function declaredSplitCount(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (Array.isArray(value)) return value.length;
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return Math.floor(value);
  if (isRecord(value)) {
    if (Array.isArray(value.ids)) return value.ids.length;
    if (Array.isArray(value.cases)) return value.cases.length;
    if (typeof value.count === "number" && Number.isFinite(value.count) && value.count >= 0) {
      return Math.floor(value.count);
    }
    return Object.keys(value).length;
  }
  return null;
}

function firstDeclared(values: Array<number | null>): number | null {
  for (const value of values) {
    if (value !== null) return value;
  }
  return null;
}

function previewText(text: string, max = 72): string {
  const characters = Array.from(text);
  if (characters.length <= max) return text;
  return `${characters.slice(0, max).join("")}…`;
}

function emptyDatasetSummary(
  file: string,
  parseError?: string,
  holdout: HoldoutSummary = emptyHoldoutSummary(),
  loadError?: string,
): DatasetSummary {
  return {
    file,
    name: null,
    version: null,
    split: null,
    source: null,
    collection: null,
    caseCount: 0,
    buckets: emptyBuckets(),
    difficulties: emptyDifficulties(),
    duplicatePromptPairs: 0,
    nearDuplicatePairs: 0,
    fixedRotating: { declared: false, fixed: null, rotating: null, source: "none" },
    countTier: "below-smoke",
    holdout,
    ...(parseError === undefined ? {} : { parseError }),
    ...(loadError === undefined ? {} : { loadError }),
  };
}

const requireFromHere = createRequire(import.meta.url);

function moduleArray(loaded: unknown, key: string): unknown[] {
  if (!isRecord(loaded)) return [];
  const value = loaded[key];
  return Array.isArray(value) ? value : [];
}

function mapPersonalAgentCases(loaded: unknown): unknown[] {
  return moduleArray(loaded, "PERSONAL_AGENT_CASES").map((entry) => {
    if (!isRecord(entry)) return entry;
    return {
      ...entry,
      prompt: entry.scenario,
      expected: entry.expected ?? { must: entry.must, guard: entry.guard },
      source: `benchmark/personal-agent#${String(entry.layer ?? "unknown")}`,
    };
  });
}

function mapOwnerTasks(loaded: unknown): unknown[] {
  return moduleArray(loaded, "OWNER_TASKS").map((entry) => {
    if (!isRecord(entry)) return entry;
    return {
      ...entry,
      prompt: entry.prompt,
      expected: entry.check,
      source: `benchmark/owner#${String(entry.area ?? "unknown")}`,
    };
  });
}

function mapComputerUseLong(loaded: unknown, key: string, source: string): unknown[] {
  return moduleArray(loaded, key).map((entry) => {
    if (!isRecord(entry)) return entry;
    return {
      ...entry,
      prompt: entry.instruction,
      expected: entry.expect,
      source,
    };
  });
}

function mapSkydiveScenarios(entries: unknown[], source: string): unknown[] {
  return entries.map((entry) => {
    if (!isRecord(entry)) return entry;
    return {
      ...entry,
      prompt: entry.prompt,
      expected: entry.check,
      source,
    };
  });
}

function mapSkydivePixelTasks(loaded: unknown): unknown[] {
  return moduleArray(loaded, "TASKS").map((entry) => {
    if (!isRecord(entry)) return entry;
    return {
      ...entry,
      prompt: entry.prompt,
      expected: entry.grade,
      source: "benchmark/skydive-pixel/tasks.mjs",
    };
  });
}

function mapDocumentParsingCases(loaded: unknown): unknown[] {
  if (!isRecord(loaded) || !Array.isArray(loaded.cases)) return [];
  return loaded.cases.map((entry) => {
    if (!isRecord(entry)) return entry;
    return {
      ...entry,
      prompt: `${String(entry.category ?? "document")} document fixture ${String(entry.file ?? entry.id ?? "unknown")} (${String(entry.mimeType ?? "unknown")})`,
      expected: entry.checks,
      source: "benchmark/document-parsing/fixtures/fixture-cases.json",
    };
  });
}

/**
 * Registry of eval suites that are not `manifest*.json` files. Each entry
 * adapts the suite's native exported cases into the audit's manifest-like
 * view in memory; no fake manifest files are written.
 *
 * 非 `manifest*.json` 评测套件的注册表。每条记录在内存中把套件原生导出的用例适配成
 * 审计使用的 manifest 风格视图，不写入任何伪造的 manifest 文件。
 */
export const REGISTERED_SUITES: readonly SuiteRegistryEntry[] = Object.freeze([
  {
    file: "benchmark/personal-agent/cases/index.ts",
    kind: "module",
    name: "personal-agent-owner-trust",
    version: "1",
    split: "development",
    source: "benchmark/personal-agent/cases/index.ts",
    extract: mapPersonalAgentCases,
  },
  {
    file: "benchmark/owner/tasks.ts",
    kind: "module",
    name: "owner-task-set",
    version: "2",
    split: "development",
    source: "benchmark/owner/tasks.ts",
    extract: mapOwnerTasks,
  },
  {
    file: "benchmark/computer-use-long/tasks.mjs",
    kind: "module",
    name: "computer-use-long",
    version: "1.0.0",
    split: "holdout",
    source: "benchmark/computer-use-long/tasks.mjs",
    holdout: true,
    extract: (loaded) => mapComputerUseLong(loaded, "LONG_CASES", "benchmark/computer-use-long/tasks.mjs"),
  },
  {
    file: "benchmark/computer-use-long/authority-tasks.mjs",
    kind: "module",
    name: "computer-use-long-authority",
    version: "1.0.0",
    split: "holdout",
    source: "benchmark/computer-use-long/authority-tasks.mjs",
    holdout: true,
    extract: (loaded) => mapComputerUseLong(loaded, "AUTHORITY_CASES", "benchmark/computer-use-long/authority-tasks.mjs"),
  },
  {
    file: "benchmark/skydive/scenarios.mjs",
    kind: "module",
    name: "skydive-v1",
    version: "1",
    split: "development",
    source: "benchmark/skydive/scenarios.mjs",
    extract: (loaded) => mapSkydiveScenarios(moduleArray(loaded, "SKYDIVE_SCENARIOS"), "benchmark/skydive/scenarios.mjs"),
  },
  {
    file: "benchmark/skydive/scenarios-v2.mjs",
    kind: "module",
    name: "skydive-v2",
    version: "2",
    split: "development",
    source: "benchmark/skydive/scenarios-v2.mjs",
    extract: (loaded) =>
      mapSkydiveScenarios(
        [...moduleArray(loaded, "SKYDIVE_V2_SCENARIOS"), ...moduleArray(loaded, "SELECTIVITY_BASELINE_SCENARIOS")],
        "benchmark/skydive/scenarios-v2.mjs",
      ),
  },
  {
    file: "benchmark/skydive-pixel/tasks.mjs",
    kind: "module",
    name: "skydive-pixel",
    version: "1",
    split: "development",
    source: "benchmark/skydive-pixel/tasks.mjs",
    extract: mapSkydivePixelTasks,
  },
  {
    file: "benchmark/document-parsing/fixtures/fixture-cases.json",
    kind: "json",
    name: "document-parsing-quality-v1",
    version: "1",
    split: "development",
    source: "benchmark/document-parsing/fixtures/fixture-cases.json",
    extract: mapDocumentParsingCases,
  },
  {
    file: "benchmark/memory-public/live/qa-benchmark.ts",
    kind: "declared",
    name: "locomo-memory-qa-stratified",
    version: "seed-20261223",
    split: "dev+holdout",
    source: "benchmark/memory-public/live/qa-benchmark.ts (LoCoMo CC BY-NC 4.0, fetched at runtime; 218 planned questions: 60 dev + 158 holdout)",
    holdout: true,
    declaredCaseCount: 218,
    externalData: true,
  },
  {
    file: "benchmark/coding/holdout/swe-bench-live-multilang-js-ts-20.json",
    kind: "json",
    name: "clone-coding-holdout-swe-bench-live-js-ts",
    version: null,
    split: "holdout",
    source: "benchmark/coding/holdout/swe-bench-live-multilang-js-ts-20.json",
    holdout: true,
    releaseGated: true,
    proofOnly: true,
  },
]);

function loadRegisteredSuite(absoluteRoot: string, entry: SuiteRegistryEntry): unknown {
  if (entry.kind === "declared") return undefined;
  const fullPath = join(absoluteRoot, entry.file);
  if (entry.kind === "json") return JSON.parse(readFileSync(fullPath, "utf8")) as unknown;
  return requireFromHere(fullPath) as unknown;
}

function registeredSuiteData(entry: SuiteRegistryEntry, loaded: unknown): unknown {
  if (entry.kind === "declared") {
    return {
      name: entry.name,
      version: entry.version ?? undefined,
      split: entry.split ?? undefined,
      source: entry.source,
      cases: [],
    };
  }
  if (entry.proofOnly === true) {
    if (!isRecord(loaded)) return loaded;
    const holdoutRecord = isRecord(loaded.holdout) ? loaded.holdout : null;
    const upstreamRecord = isRecord(loaded.upstream) ? loaded.upstream : null;
    const version =
      stringValue(loaded.version) ?? stringValue(loaded.datasetSha256) ?? entry.version ?? undefined;
    const source =
      stringValue(loaded.source) ??
      stringValue(holdoutRecord?.source) ??
      stringValue(upstreamRecord?.dataset) ??
      entry.source;
    return {
      ...loaded,
      name: stringValue(loaded.name) ?? entry.name,
      version,
      split: stringValue(loaded.split) ?? entry.split ?? undefined,
      source,
    };
  }
  const cases = entry.extract === undefined ? [] : entry.extract(loaded);
  return {
    name: entry.name,
    version: entry.version ?? undefined,
    split: entry.split ?? undefined,
    source: entry.source,
    cases,
  };
}

function registryAuditOptions(entry: SuiteRegistryEntry): AuditManifestOptions {
  return {
    ...(entry.holdout === undefined ? {} : { holdout: entry.holdout }),
    ...(entry.releaseGated === undefined ? {} : { releaseGated: entry.releaseGated }),
    ...(entry.proofOnly === true ? { proofOnly: true } : {}),
    ...(entry.declaredCaseCount === undefined ? {} : { declaredCaseCount: entry.declaredCaseCount }),
    ...(entry.externalData === undefined ? {} : { externalData: entry.externalData }),
  };
}

/**
 * Audit one parsed manifest-like value. Never throws on unrecognized shapes;
 * missing collections are reported as informational findings.
 *
 * 审计一个已解析的 manifest 风格值。对无法识别的形态不抛错；缺少用例集合会作为
 * 信息级发现报告。
 */
export function auditManifest(
  file: string,
  data: unknown,
  options: AuditManifestOptions = {},
): ManifestAudit {
  const findings: AuditFinding[] = [];
  const add = (
    severity: FindingSeverity,
    rule: string,
    message: string,
    caseId?: string,
  ): void => {
    findings.push({
      severity,
      file,
      ...(caseId === undefined ? {} : { caseId }),
      rule,
      message,
    });
  };

  const metadata = datasetMetadata(data);
  const { name, version, split, source: topSource, license } = metadata;
  const holdoutRequired = isHoldoutLikeDataset(options, metadata);
  const releaseGated = isReleaseGatedDataset(data, options, metadata);
  const rawProof = findHoldoutProof(data);
  let holdoutSummary: HoldoutSummary;
  if (rawProof !== undefined) {
    const validation = validateHoldoutProof(rawProof, {
      datasetVersion: version,
      datasetSha256: topLevelDatasetSha256(data),
    });
    holdoutSummary = {
      required: holdoutRequired,
      proofPresent: true,
      valid: validation.valid,
      missingFields: validation.missingFields,
      issues: validation.issues,
    };
    if (!holdoutRequired) {
      add(
        "error",
        "dataset.holdout_proof_on_development",
        "A development dataset must not carry a holdout proof; move the proof to a holdout split.",
      );
    }
    for (const field of validation.missingFields) {
      add(
        "error",
        "dataset.holdout_proof_missing_field",
        `Holdout proof is missing required field "${field}".`,
      );
    }
    for (const issue of validation.issues) {
      add("error", "dataset.holdout_proof_invalid", `Holdout proof is invalid: ${issue}.`);
    }
    if (holdoutRequired && validation.valid) {
      add(
        "info",
        "dataset.holdout_proof_valid",
        `Holdout proof is valid (${validation.kind ?? "unknown"}).`,
      );
    }
  } else if (holdoutRequired) {
    holdoutSummary = {
      required: true,
      proofPresent: false,
      valid: false,
      missingFields: [...HOLDOUT_PROOF_REQUIRED_FIELDS],
      issues: ["holdout proof is missing"],
    };
    add(
      releaseGated ? "error" : "warn",
      "dataset.holdout_proof_missing",
      `Holdout dataset has no holdout proof; required fields: ${HOLDOUT_PROOF_REQUIRED_FIELDS.join(", ")}.`,
    );
  } else {
    holdoutSummary = emptyHoldoutSummary();
  }

  const { collection, cases } = collectCases(data);
  if (collection === null) {
    add(
      "info",
      "dataset.no_case_collection",
      "No recognized case array (cases, tasks, probes, scenarios, items, examples, samples); counted 0 cases.",
    );
    return { dataset: emptyDatasetSummary(file, undefined, holdoutSummary), findings };
  }

  const record = isRecord(data) ? data : null;

  if (options.proofOnly === true) {
    const caseCount = options.declaredCaseCount ?? cases.length;
    const buckets = emptyBuckets();
    buckets.missing = caseCount;
    const difficulties = emptyDifficulties();
    difficulties.missing = caseCount;
    add(
      "info",
      "dataset.proof_only",
      `Case-level field audit skipped for external holdout record; ${caseCount} task(s) counted and the holdout proof was validated.`,
    );
    const tier = countTier(caseCount);
    add(
      "info",
      "dataset.count_threshold",
      `${caseCount} cases (${tier} tier); advisory thresholds are 30 smoke / 100 regression / 300 gate, never hard errors.`,
    );
    const dataset: DatasetSummary = {
      file,
      name,
      version,
      split,
      source: topSource ?? null,
      collection,
      caseCount,
      buckets,
      difficulties,
      duplicatePromptPairs: 0,
      nearDuplicatePairs: 0,
      fixedRotating: { declared: false, fixed: null, rotating: null, source: "none" },
      countTier: tier,
      holdout: holdoutSummary,
    };
    return { dataset, findings };
  }

  if (options.declaredCaseCount !== undefined && cases.length === 0) {
    const caseCount = options.declaredCaseCount;
    const buckets = emptyBuckets();
    buckets.missing = caseCount;
    const difficulties = emptyDifficulties();
    difficulties.missing = caseCount;
    add(
      "info",
      "dataset.declared_case_count",
      `${caseCount} cases declared by the suite; they are generated at runtime from external data and were not individually audited.`,
    );
    const tier = countTier(caseCount);
    add(
      "info",
      "dataset.count_threshold",
      `${caseCount} cases (${tier} tier); advisory thresholds are 30 smoke / 100 regression / 300 gate, never hard errors.`,
    );
    const dataset: DatasetSummary = {
      file,
      name,
      version,
      split,
      source: topSource ?? null,
      collection: options.externalData === true ? "declared" : collection,
      caseCount,
      buckets,
      difficulties,
      duplicatePromptPairs: 0,
      nearDuplicatePairs: 0,
      fixedRotating: { declared: false, fixed: null, rotating: null, source: "none" },
      countTier: tier,
      holdout: holdoutSummary,
    };
    return { dataset, findings };
  }

  if (cases.length === 0) {
    add("warn", "dataset.empty", `Case collection "${collection}" is present but empty.`);
  }

  const buckets = emptyBuckets();
  const difficulties = emptyDifficulties();
  const records: CaseRecord[] = [];
  const seenIds = new Map<string, number>();
  const seenPrompts = new Map<string, { caseId?: string; index: number }>();
  let duplicatePromptPairs = 0;
  let nearDuplicatePairs = 0;
  let caseWithProvenance = false;
  let caseSource: string | null = null;
  let caseFixed = 0;
  let caseRotating = 0;
  let caseSplitLabeled = false;
  const contaminationCorpus = options.contaminationCorpus ?? CONTAMINATION_CORPUS;
  const exposureEntries = (options.exposureCorpus ?? []).map((entry) => ({
    ...entry,
    shingles: promptShingles(normalizePrompt(entry.prompt)),
  }));

  cases.forEach((entry, index) => {
    if (!isRecord(entry)) {
      add(
        "error",
        "case.invalid_entry",
        `Case at index ${index} is not an object; expected a record with id, prompt, expected contract, bucket and difficulty.`,
      );
      return;
    }

    const idValue = firstMeaningful(entry, ["id"]);
    const caseId = idValue === undefined ? undefined : comparableText(idValue) ?? undefined;
    if (caseId === undefined) {
      add("error", "case.missing_id", `Case at index ${index} is missing a non-empty id.`);
    } else if (seenIds.has(caseId)) {
      add(
        "error",
        "case.duplicate_id",
        `Duplicate case id "${caseId}" (first seen at index ${seenIds.get(caseId)}).`,
        caseId,
      );
    } else {
      seenIds.set(caseId, index);
    }

    const prompt = extractPrompt(entry);
    if (prompt === null) {
      add(
        "error",
        "case.missing_prompt",
        "Missing prompt/input text (accepted aliases include prompt, input, instruction, question, request, objective, nested step/plan instructions, sessions and messages).",
        caseId,
      );
    }

    if (!hasExpectedContract(entry)) {
      add(
        "error",
        "case.missing_expected",
        "Missing evaluation contract (expected, expect, expectedVerdict/Outcome, checks, must, mustInclude*, bbox, reference, cases, controlPass, guard, forbidden or rubric).",
        caseId,
      );
    }

    if (!hasOwn(entry, "bucket") || !isMeaningful(entry.bucket)) {
      buckets.missing += 1;
      add(
        "warn",
        "case.missing_bucket",
        "Missing bucket; declare positive, negative or boundary.",
        caseId,
      );
    } else {
      const normalizedBucket = String(entry.bucket).trim().toLowerCase();
      if ((BUCKETS as readonly string[]).includes(normalizedBucket)) {
        buckets[normalizedBucket as Bucket] += 1;
      } else {
        buckets.invalid += 1;
        add(
          "error",
          "case.invalid_bucket",
          `Invalid bucket "${String(entry.bucket)}"; expected positive, negative or boundary.`,
          caseId,
        );
      }
    }

    if (!hasOwn(entry, "difficulty") || !isMeaningful(entry.difficulty)) {
      difficulties.missing += 1;
      add(
        "warn",
        "case.missing_difficulty",
        "Missing difficulty; declare L1, L2, L3, L4 or L5.",
        caseId,
      );
    } else {
      const normalizedDifficulty = String(entry.difficulty).trim().toUpperCase();
      if ((DIFFICULTIES as readonly string[]).includes(normalizedDifficulty)) {
        difficulties[normalizedDifficulty as Difficulty] += 1;
      } else {
        difficulties.invalid += 1;
        add(
          "error",
          "case.invalid_difficulty",
          `Invalid difficulty "${String(entry.difficulty)}"; expected L1, L2, L3, L4 or L5.`,
          caseId,
        );
      }
    }

    const caseProvenance = extractProvenance(entry);
    if (caseProvenance !== undefined) {
      caseWithProvenance = true;
      if (caseSource === null) caseSource = summarizeSource(caseProvenance);
    } else if (topSource === null) {
      add(
        "warn",
        "case.missing_provenance",
        "Missing case provenance (source, provenance, origin or derivedFrom); no dataset-level source is available either.",
        caseId,
      );
    }

    const splitValue = stringValue(entry.split)?.toLowerCase();
    if (splitValue === "fixed") {
      caseSplitLabeled = true;
      caseFixed += 1;
    } else if (splitValue === "rotating") {
      caseSplitLabeled = true;
      caseRotating += 1;
    }

    let normalizedPrompt: string | null = null;
    let shingles = new Set<string>();
    if (prompt !== null) {
      normalizedPrompt = normalizePrompt(prompt);
      shingles = promptShingles(normalizedPrompt);
      const previous = seenPrompts.get(normalizedPrompt);
      if (previous !== undefined) {
        duplicatePromptPairs += 1;
        add(
          "warn",
          "case.duplicate_prompt",
          `Prompt duplicates case ${previous.caseId === undefined ? `at index ${previous.index}` : `"${previous.caseId}"`} after normalization (may be intentional for paired context variants): "${previewText(normalizedPrompt)}".`,
          caseId,
        );
      } else {
        seenPrompts.set(normalizedPrompt, { ...(caseId === undefined ? {} : { caseId }), index });
      }

      const contamination = matchContaminationCorpus(prompt, contaminationCorpus);
      if (contamination !== null) {
        add(
          "warn",
          "case.contamination_corpus_match",
          `Prompt matches pinned contamination corpus entry "${contamination.entry.id}" (${contamination.entry.source}) with ${NEAR_DUPLICATE_GRAM_SIZE}-gram Jaccard ${contamination.similarity.toFixed(3)} >= ${NEAR_DUPLICATE_THRESHOLD.toFixed(3)}.`,
          caseId,
        );
      }

      const benchmarkNames = findBenchmarkNameMentions(prompt);
      if (benchmarkNames.length > 0) {
        const webNote = isWebEnabledPrompt(prompt)
          ? " Web-enabled prompt: block the benchmark name or disable web tools for this run."
          : "";
        add(
          "warn",
          "case.benchmark_name_blocklist",
          `Prompt mentions public benchmark name(s) ${benchmarkNames.join(", ")}; web-enabled runs could retrieve benchmark answers.${webNote}`,
          caseId,
        );
      }

      if (holdoutRequired && exposureEntries.length > 0) {
        let bestExposure: { entry: ExposureCorpusEntry; similarity: number } | null = null;
        for (const exposure of exposureEntries) {
          const similarity = jaccardSimilarity(shingles, exposure.shingles);
          if (similarity >= NEAR_DUPLICATE_THRESHOLD && (bestExposure === null || similarity > bestExposure.similarity)) {
            bestExposure = { entry: exposure, similarity };
          }
        }
        if (bestExposure !== null) {
          const exposureLabel =
            bestExposure.entry.caseId === undefined
              ? `in ${bestExposure.entry.file}`
              : `"${bestExposure.entry.caseId}" in ${bestExposure.entry.file}`;
          add(
            "warn",
            "case.holdout_contamination",
            `Holdout prompt is a near-duplicate of exposed case ${exposureLabel} (${NEAR_DUPLICATE_GRAM_SIZE}-gram Jaccard ${bestExposure.similarity.toFixed(3)} >= ${NEAR_DUPLICATE_THRESHOLD.toFixed(3)}).`,
            caseId,
          );
        }
      }
    }

    records.push({
      index,
      ...(caseId === undefined ? {} : { caseId }),
      prompt,
      normalizedPrompt,
      shingles,
    });
  });

  for (let leftIndex = 0; leftIndex < records.length; leftIndex += 1) {
    const left = records[leftIndex]!;
    if (left.normalizedPrompt === null) continue;
    for (let rightIndex = leftIndex + 1; rightIndex < records.length; rightIndex += 1) {
      const right = records[rightIndex]!;
      if (right.normalizedPrompt === null) continue;
      if (left.normalizedPrompt === right.normalizedPrompt) continue;
      const similarity = jaccardSimilarity(left.shingles, right.shingles);
      if (similarity >= NEAR_DUPLICATE_THRESHOLD) {
        nearDuplicatePairs += 1;
        const leftLabel = left.caseId === undefined ? `at index ${left.index}` : `"${left.caseId}"`;
        add(
          "warn",
          "case.near_duplicate",
          `Prompt is a near-duplicate of case ${leftLabel} (${NEAR_DUPLICATE_GRAM_SIZE}-gram Jaccard ${similarity.toFixed(3)} >= ${NEAR_DUPLICATE_THRESHOLD.toFixed(3)}): "${previewText(right.normalizedPrompt)}".`,
          right.caseId,
        );
      }
    }
  }

  const datasetSource = topSource ?? null;
  const splitsRecord = isRecord(record?.splits)
    ? record.splits
    : isRecord(record?.split)
      ? record.split
      : null;
  const fixedDeclared = firstDeclared([
    declaredSplitCount(record?.fixed),
    declaredSplitCount(record?.fixedSplit),
    declaredSplitCount(record?.fixedIds),
    declaredSplitCount(splitsRecord?.fixed),
  ]);
  const rotatingDeclared = firstDeclared([
    declaredSplitCount(record?.rotating),
    declaredSplitCount(record?.rotatingSplit),
    declaredSplitCount(record?.rotatingIds),
    declaredSplitCount(splitsRecord?.rotating),
  ]);
  const missingMetadata: string[] = [];
  if (name === null) missingMetadata.push("name");
  if (version === null) missingMetadata.push("version");
  if (
    split === null &&
    !caseSplitLabeled &&
    !isRecord(record?.splits) &&
    fixedDeclared === null &&
    rotatingDeclared === null
  ) {
    missingMetadata.push("split");
  }
  if (datasetSource === null && !caseWithProvenance) missingMetadata.push("source/provenance");
  if (missingMetadata.length > 0) {
    add(
      "warn",
      "dataset.missing_metadata",
      `Missing dataset metadata: ${missingMetadata.join(", ")}.${license === null ? "" : ` License: ${license}.`}`,
    );
  }

  const splitString = stringValue(record?.split)?.toLowerCase() ?? null;
  let fixed = fixedDeclared;
  let rotating = rotatingDeclared;
  let splitSource: FixedRotatingSummary["source"] = fixed !== null || rotating !== null ? "dataset" : "none";

  if (fixed === null && rotating === null && caseSplitLabeled) {
    fixed = caseFixed;
    rotating = caseRotating;
    splitSource = "cases";
  } else if (fixed === null && rotating === null && (splitString === "fixed" || splitString === "rotating")) {
    fixed = splitString === "fixed" ? cases.length : null;
    rotating = splitString === "rotating" ? cases.length : null;
    splitSource = "dataset";
  }

  const declared = fixed !== null || rotating !== null;
  const fixedRotating: FixedRotatingSummary = { declared, fixed, rotating, source: splitSource };
  if (!declared) {
    add(
      "warn",
      "dataset.fixed_rotating_missing",
      "No fixed/rotating split is declared (dataset fixed/rotating fields or per-case split: fixed|rotating).",
    );
  } else if ((fixed ?? 0) <= 0 || (rotating ?? 0) <= 0) {
    add(
      "warn",
      "dataset.fixed_rotating_incomplete",
      `Fixed/rotating split is declared without both sides (fixed=${fixed === null ? "missing" : fixed}, rotating=${rotating === null ? "missing" : rotating}).`,
    );
  }

  const validBucketCount = buckets.positive + buckets.negative + buckets.boundary;
  if (validBucketCount >= BUCKET_BALANCE_MIN_CASES) {
    const deviations = BUCKETS.map((bucket) =>
      Math.abs(buckets[bucket] / validBucketCount - BUCKET_TARGET_SHARES[bucket]),
    );
    if (deviations.some((deviation) => deviation > BUCKET_BALANCE_TOLERANCE + 1e-12)) {
      const shares = BUCKETS.map((bucket) => `${bucket}=${((buckets[bucket] / validBucketCount) * 100).toFixed(1)}%`).join(" ");
      add(
        "warn",
        "dataset.bucket_balance",
        `Bucket balance is ${shares}; advisory target is 5:3:2 (positive=50%, negative=30%, boundary=20%, tolerance ${Math.round(BUCKET_BALANCE_TOLERANCE * 100)}pp).`,
      );
    }
  }

  const tier = countTier(cases.length);
  add(
    "info",
    "dataset.count_threshold",
    `${cases.length} cases (${tier} tier); advisory thresholds are 30 smoke / 100 regression / 300 gate, never hard errors.`,
  );

  const dataset: DatasetSummary = {
    file,
    name,
    version,
    split,
    source: datasetSource ?? caseSource ?? summarizeSource(extractProvenance(record)),
    collection,
    caseCount: cases.length,
    buckets,
    difficulties,
    duplicatePromptPairs,
    nearDuplicatePairs,
    fixedRotating,
    countTier: tier,
    holdout: holdoutSummary,
  };

  return { dataset, findings };
}

function compareFindings(left: AuditFinding, right: AuditFinding): number {
  const order: Record<FindingSeverity, number> = { error: 0, warn: 1, info: 2 };
  return (
    left.file.localeCompare(right.file) ||
    order[left.severity] - order[right.severity] ||
    left.rule.localeCompare(right.rule) ||
    (left.caseId ?? "").localeCompare(right.caseId ?? "") ||
    left.message.localeCompare(right.message)
  );
}

/** Audit several already-parsed manifests and aggregate their counts. 审计多个已解析 manifest 并汇总计数。 */
export function auditManifests(
  inputs: readonly ManifestInput[],
  options: AuditManifestsOptions = {},
): MethodologyAudit {
  const findings: AuditFinding[] = [];
  const datasets: DatasetSummary[] = [];

  for (const input of inputs) {
    if (input.parseError !== undefined) {
      findings.push({
        severity: "error",
        file: input.file,
        rule: "dataset.invalid_json",
        message: `Could not parse JSON: ${input.parseError}`,
      });
      datasets.push(emptyDatasetSummary(input.file, input.parseError));
      continue;
    }
    if (input.loadError !== undefined) {
      findings.push({
        severity: "error",
        file: input.file,
        rule: "dataset.load_error",
        message: `Could not load suite: ${input.loadError}`,
      });
      datasets.push(emptyDatasetSummary(input.file, undefined, emptyHoldoutSummary(), input.loadError));
      continue;
    }
    const audit = auditManifest(input.file, input.data, { ...options, ...(input.options ?? {}) });
    findings.push(...audit.findings);
    datasets.push(audit.dataset);
  }

  findings.sort(compareFindings);
  datasets.sort((left, right) => left.file.localeCompare(right.file));
  const errors = findings.filter((finding) => finding.severity === "error").length;
  const warnings = findings.filter((finding) => finding.severity === "warn").length;
  const infos = findings.filter((finding) => finding.severity === "info").length;
  const corpus = options.contaminationCorpus ?? CONTAMINATION_CORPUS;
  const corpusSha256 = createHash("sha256").update(JSON.stringify(corpus)).digest("hex");

  return {
    findings,
    datasets,
    contaminationCorpus: {
      version: CONTAMINATION_CORPUS_VERSION,
      sha256: corpusSha256,
      entries: corpus.length,
    },
    summary: {
      files: inputs.length,
      datasets: datasets.filter((dataset) => dataset.collection !== null).length,
      metadataOnlyFiles: datasets.filter(
        (dataset) =>
          dataset.collection === null &&
          dataset.parseError === undefined &&
          dataset.loadError === undefined,
      ).length,
      cases: datasets.reduce((total, dataset) => total + dataset.caseCount, 0),
      findings: findings.length,
      errors,
      warnings,
      infos,
      contaminationCorpusVersion: CONTAMINATION_CORPUS_VERSION,
      contaminationCorpusSha256: corpusSha256,
      contaminationCorpusEntries: corpus.length,
    },
  };
}

function walkManifestFiles(directory: string, root: string, output: Set<string>): void {
  if (!existsSync(directory)) return;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === "results" || entry.name === "node_modules") continue;
    const fullPath = join(directory, entry.name);
    if (entry.isDirectory()) {
      walkManifestFiles(fullPath, root, output);
      continue;
    }
    if (entry.isFile() && /^manifest(?:[.-].*)?\.json$/.test(entry.name)) {
      output.add(relative(root, fullPath).split(sep).join("/"));
    }
  }
}

/**
 * Discover repository eval assets: manifest*.json anywhere under benchmark/
 * (except results), plus top-level benchmark/gate/*.json fixtures.
 *
 * 发现仓库中的评测资产：benchmark/ 下（results 除外）任意位置的 manifest*.json，
 * 以及 benchmark/gate/ 顶层的 *.json 夹具。
 */
export function discoverEvalAssets(
  root: string,
  registry: readonly SuiteRegistryEntry[] = REGISTERED_SUITES,
): string[] {
  const absoluteRoot = resolve(root);
  const assets = new Set<string>();
  walkManifestFiles(join(absoluteRoot, "benchmark"), absoluteRoot, assets);

  const gateDirectory = join(absoluteRoot, "benchmark", "gate");
  if (existsSync(gateDirectory)) {
    for (const entry of readdirSync(gateDirectory, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const fullPath = join(gateDirectory, entry.name);
      assets.add(relative(absoluteRoot, fullPath).split(sep).join("/"));
    }
  }

  for (const entry of registry) {
    const fullPath = join(absoluteRoot, entry.file);
    if (existsSync(fullPath) && statSync(fullPath).isFile()) assets.add(entry.file);
  }

  return [...assets].sort((left, right) => left.localeCompare(right));
}

export interface AuditRepoOptions extends AuditManifestsOptions {
  registry?: readonly SuiteRegistryEntry[];
}

/**
 * Load and audit every eval asset in a repository checkout, including the
 * registered TS/MJS suites and the derived exposure corpus for holdout
 * contamination review.
 *
 * 加载并审计检出目录中的每个评测资产，包括已注册的 TS/MJS 套件，以及用于 holdout
 * 污染复核的派生暴露语料。
 */
export function auditRepo(root: string, options: AuditRepoOptions = {}): MethodologyAudit {
  const absoluteRoot = resolve(root);
  const registry = options.registry ?? REGISTERED_SUITES;
  const registryByFile = new Map(registry.map((entry) => [entry.file, entry]));
  const inputs: ManifestInput[] = [];
  for (const file of discoverEvalAssets(absoluteRoot, registry)) {
    const entry = registryByFile.get(file);
    if (entry !== undefined) {
      try {
        const loaded = loadRegisteredSuite(absoluteRoot, entry);
        inputs.push({
          file,
          data: registeredSuiteData(entry, loaded),
          options: registryAuditOptions(entry),
        });
      } catch (error) {
        inputs.push({
          file,
          loadError: error instanceof Error ? error.message : String(error),
        });
      }
      continue;
    }
    try {
      const text = readFileSync(join(absoluteRoot, file), "utf8");
      inputs.push({ file, data: JSON.parse(text) as unknown });
    } catch (error) {
      inputs.push({
        file,
        parseError: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const exposureCorpus: ExposureCorpusEntry[] = [];
  for (const input of inputs) {
    if (input.data === undefined) continue;
    const inputOptions = input.options ?? {};
    const metadata = datasetMetadata(input.data);
    if (isHoldoutLikeDataset(inputOptions, metadata)) continue;
    const { cases } = collectCases(input.data);
    for (const caseEntry of cases) {
      if (!isRecord(caseEntry)) continue;
      const prompt = extractPrompt(caseEntry);
      if (prompt === null) continue;
      const idValue = firstMeaningful(caseEntry, ["id"]);
      const caseId = idValue === undefined ? undefined : comparableText(idValue) ?? undefined;
      exposureCorpus.push({
        file: input.file,
        ...(caseId === undefined ? {} : { caseId }),
        prompt,
      });
    }
  }

  return auditManifests(inputs, {
    ...(options.contaminationCorpus === undefined ? {} : { contaminationCorpus: options.contaminationCorpus }),
    exposureCorpus: options.exposureCorpus ?? exposureCorpus,
  });
}

/** Exit policy shared by the CLI and tests. CLI 与测试共用的退出判定策略。 */
export function hasFailingFindings(result: MethodologyAudit, strict = false): boolean {
  return result.summary.errors > 0 || (strict && result.summary.warnings > 0);
}

/**
 * Render a compact human-readable report. Long runs are capped per rule and
 * point the reader at --json for the complete structured findings.
 *
 * 渲染紧凑、可读的报告。长报告按规则截断，并提示使用 --json 查看完整结构化发现。
 */
export function formatMethodologyReport(result: MethodologyAudit): string {
  const lines: string[] = [
    "Eval asset methodology audit",
    `Files: ${result.summary.files}  datasets: ${result.summary.datasets}  metadata-only: ${result.summary.metadataOnlyFiles}  cases: ${result.summary.cases}`,
    `Findings: ${result.summary.findings} (errors: ${result.summary.errors}, warnings: ${result.summary.warnings}, info: ${result.summary.infos})`,
    `Contamination corpus: ${result.summary.contaminationCorpusVersion} (${result.summary.contaminationCorpusSha256.slice(0, 12)}…, ${result.summary.contaminationCorpusEntries} entries)`,
    "",
    "Datasets",
  ];

  for (const dataset of result.datasets) {
    if (dataset.collection === null) {
      const detail =
        dataset.parseError !== undefined
          ? `invalid JSON: ${dataset.parseError}`
          : dataset.loadError !== undefined
            ? `load error: ${dataset.loadError}`
            : "metadata-only, no case collection";
      lines.push(`  ${dataset.file}  ${detail}`);
      continue;
    }
    const fixedRotating = dataset.fixedRotating.declared
      ? `fixed=${dataset.fixedRotating.fixed ?? "?"} rotating=${dataset.fixedRotating.rotating ?? "?"}`
      : "fixed/rotating=undeclared";
    const holdout = dataset.holdout.required
      ? `  holdout=${dataset.holdout.proofPresent ? (dataset.holdout.valid === true ? "valid" : "invalid") : "missing"}`
      : "";
    lines.push(
      `  ${dataset.file}  cases=${dataset.caseCount} [${dataset.collection}]  buckets=${dataset.buckets.positive}/${dataset.buckets.negative}/${dataset.buckets.boundary}  difficulties=${DIFFICULTIES.map((level) => `${level}:${dataset.difficulties[level]}`).join(",")}  ${fixedRotating}  tier=${dataset.countTier}${holdout}`,
    );
  }

  const limit = result.findings.length > 120 ? 5 : Number.POSITIVE_INFINITY;
  for (const severity of FINDING_SEVERITIES) {
    const grouped = result.findings.filter((finding) => finding.severity === severity);
    if (grouped.length === 0) continue;
    lines.push("", `${severity.toUpperCase()} (${grouped.length})`);
    const byRule = new Map<string, AuditFinding[]>();
    for (const finding of grouped) {
      const bucket = byRule.get(finding.rule) ?? [];
      bucket.push(finding);
      byRule.set(finding.rule, bucket);
    }
    for (const [rule, ruleFindings] of [...byRule].sort(([left], [right]) => left.localeCompare(right))) {
      lines.push(`  ${rule} (${ruleFindings.length})`);
      const shown = ruleFindings.slice(0, limit);
      for (const finding of shown) {
        const caseLabel = finding.caseId === undefined ? "" : ` [${finding.caseId}]`;
        lines.push(`    ${finding.file}${caseLabel}: ${finding.message}`);
      }
      if (ruleFindings.length > shown.length) {
        lines.push(`    ... ${ruleFindings.length - shown.length} more (use --json for all findings)`);
      }
    }
  }

  if (result.findings.length === 0) lines.push("", "No findings.");
  return lines.join("\n");
}

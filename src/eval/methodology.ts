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
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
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
  parseError?: string;
}

export interface ManifestAudit {
  dataset: DatasetSummary;
  findings: AuditFinding[];
}

export interface ManifestInput {
  file: string;
  data?: unknown;
  parseError?: string;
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
}

export interface MethodologyAudit {
  findings: AuditFinding[];
  datasets: DatasetSummary[];
  summary: MethodologySummary;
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

function emptyDatasetSummary(file: string, parseError?: string): DatasetSummary {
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
    ...(parseError === undefined ? {} : { parseError }),
  };
}

/**
 * Audit one parsed manifest-like value. Never throws on unrecognized shapes;
 * missing collections are reported as informational findings.
 *
 * 审计一个已解析的 manifest 风格值。对无法识别的形态不抛错；缺少用例集合会作为
 * 信息级发现报告。
 */
export function auditManifest(file: string, data: unknown): ManifestAudit {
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

  const { collection, cases } = collectCases(data);
  if (collection === null) {
    add(
      "info",
      "dataset.no_case_collection",
      "No recognized case array (cases, tasks, probes, scenarios, items, examples, samples); counted 0 cases.",
    );
    return { dataset: emptyDatasetSummary(file), findings };
  }

  const record = isRecord(data) ? data : null;
  const name = datasetMetadataField(data, ["name", "title"]);
  const version = datasetMetadataField(data, ["version", "schemaVersion"]);
  const split = datasetMetadataField(data, ["split"]);
  const topSource = datasetMetadataField(data, ["source", "provenance", "origin"]);
  const license = datasetMetadataField(data, ["license"]);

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
export function auditManifests(inputs: readonly ManifestInput[]): MethodologyAudit {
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
    const audit = auditManifest(input.file, input.data);
    findings.push(...audit.findings);
    datasets.push(audit.dataset);
  }

  findings.sort(compareFindings);
  datasets.sort((left, right) => left.file.localeCompare(right.file));
  const errors = findings.filter((finding) => finding.severity === "error").length;
  const warnings = findings.filter((finding) => finding.severity === "warn").length;
  const infos = findings.filter((finding) => finding.severity === "info").length;

  return {
    findings,
    datasets,
    summary: {
      files: inputs.length,
      datasets: datasets.filter((dataset) => dataset.collection !== null).length,
      metadataOnlyFiles: datasets.filter(
        (dataset) => dataset.collection === null && dataset.parseError === undefined,
      ).length,
      cases: datasets.reduce((total, dataset) => total + dataset.caseCount, 0),
      findings: findings.length,
      errors,
      warnings,
      infos,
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
export function discoverEvalAssets(root: string): string[] {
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

  return [...assets].sort((left, right) => left.localeCompare(right));
}

/** Load and audit every eval asset in a repository checkout. 加载并审计检出目录中的每个评测资产。 */
export function auditRepo(root: string): MethodologyAudit {
  const absoluteRoot = resolve(root);
  const inputs: ManifestInput[] = discoverEvalAssets(absoluteRoot).map((file) => {
    try {
      const text = readFileSync(join(absoluteRoot, file), "utf8");
      return { file, data: JSON.parse(text) as unknown };
    } catch (error) {
      return {
        file,
        parseError: error instanceof Error ? error.message : String(error),
      };
    }
  });
  return auditManifests(inputs);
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
    "",
    "Datasets",
  ];

  for (const dataset of result.datasets) {
    if (dataset.collection === null) {
      const detail = dataset.parseError === undefined ? "metadata-only, no case collection" : `invalid JSON: ${dataset.parseError}`;
      lines.push(`  ${dataset.file}  ${detail}`);
      continue;
    }
    const fixedRotating = dataset.fixedRotating.declared
      ? `fixed=${dataset.fixedRotating.fixed ?? "?"} rotating=${dataset.fixedRotating.rotating ?? "?"}`
      : "fixed/rotating=undeclared";
    lines.push(
      `  ${dataset.file}  cases=${dataset.caseCount} [${dataset.collection}]  buckets=${dataset.buckets.positive}/${dataset.buckets.negative}/${dataset.buckets.boundary}  difficulties=${DIFFICULTIES.map((level) => `${level}:${dataset.difficulties[level]}`).join(",")}  ${fixedRotating}  tier=${dataset.countTier}`,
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

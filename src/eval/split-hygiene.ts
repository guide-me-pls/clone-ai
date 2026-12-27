import {
  NEAR_DUPLICATE_THRESHOLD,
  jaccardSimilarity,
  normalizePrompt,
  promptShingles,
} from "./methodology.ts";

export type SplitHygieneSeverity = "error" | "warn";

export type SplitHygieneRule =
  | "case.exact_prompt_cross_split"
  | "case.near_duplicate_prompt_cross_split"
  | "case.shared_identifier_cross_split"
  | "case.missing_split";

export interface SplitHygieneIdentifier {
  kind: string;
  value: string;
}

export interface SplitHygieneFinding {
  severity: SplitHygieneSeverity;
  rule: SplitHygieneRule;
  caseIds: string[];
  splits: string[];
  message: string;
  similarity?: number;
  identifier?: SplitHygieneIdentifier;
}

export interface SplitHygieneSummary {
  cases: number;
  knownSplitCases: number;
  unknownSplitCases: number;
  crossSplitPairs: number;
  exactPromptDuplicates: number;
  nearPromptDuplicates: number;
  sharedIdentifiers: number;
  missingSplits: number;
  errors: number;
  warnings: number;
  findings: number;
  clean: boolean;
}

export interface SplitHygieneReport {
  findings: SplitHygieneFinding[];
  summary: SplitHygieneSummary;
}

const CASE_COLLECTION_KEYS = ["cases", "tasks", "probes", "scenarios", "items", "examples", "samples"] as const;
const PROMPT_FIELDS = [
  "prompt",
  "input",
  "instruction",
  "question",
  "request",
  "objective",
  "task",
  "summary",
  "userPrompt",
  "user_input",
] as const;
const IDENTIFIER_FIELDS = [
  "family",
  "familyId",
  "family_id",
  "group",
  "groupId",
  "group_id",
  "sourceId",
  "source_id",
  "sourceRunId",
  "source_run_id",
  "provenanceId",
  "provenance_id",
  "derivedFrom",
  "derived_from",
  "source",
  "provenance",
  "origin",
] as const;
const NESTED_IDENTIFIER_FIELDS = [
  "id",
  "familyId",
  "family_id",
  "groupId",
  "group_id",
  "sourceId",
  "source_id",
  "sourceRunId",
  "source_run_id",
  "provenanceId",
  "provenance_id",
  "derivedFrom",
  "derived_from",
] as const;
const SPLIT_ALIASES: Record<string, string> = {
  dev: "development",
  develop: "development",
  val: "validation",
  valid: "validation",
};
const RULE_ORDER: Record<SplitHygieneRule, number> = {
  "case.exact_prompt_cross_split": 0,
  "case.shared_identifier_cross_split": 1,
  "case.near_duplicate_prompt_cross_split": 2,
  "case.missing_split": 3,
};

interface CaseRecord {
  index: number;
  id: string;
  split: string;
  normalizedPrompt: string | null;
  shingles: Set<string>;
  identifiers: Array<SplitHygieneIdentifier & { normalized: string }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function meaningful(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (isRecord(value)) return Object.keys(value).length > 0;
  return true;
}

function comparableText(value: unknown): string | null {
  if (typeof value === "string") {
    const text = value.trim();
    return text.length > 0 ? text : null;
  }
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    const parts = value.map(comparableText).filter((part): part is string => part !== null);
    return parts.length > 0 ? parts.join("\n") : null;
  }
  if (isRecord(value) && Object.keys(value).length > 0) return JSON.stringify(value);
  return null;
}

function firstComparable(record: Record<string, unknown>, fields: readonly string[]): string | null {
  for (const field of fields) {
    if (!Object.prototype.hasOwnProperty.call(record, field)) continue;
    const text = comparableText(record[field]);
    if (text !== null) return text;
  }
  return null;
}

function extractPrompt(value: unknown): string | null {
  if (!isRecord(value)) return null;
  const direct = firstComparable(value, PROMPT_FIELDS);
  if (direct !== null) return direct;
  if (isRecord(value.step)) {
    const nested = firstComparable(value.step, ["instructions", "instruction", "prompt"]);
    if (nested !== null) return nested;
  }
  if (isRecord(value.plan) && Array.isArray(value.plan.steps)) {
    const parts = value.plan.steps
      .map((step) => isRecord(step) ? firstComparable(step, ["instructions", "instruction", "prompt"]) : null)
      .filter((part): part is string => part !== null);
    if (parts.length > 0) return parts.join("\n");
  }
  if (Array.isArray(value.sessions)) {
    const sessions = comparableText(value.sessions);
    if (sessions !== null) return sessions;
  }
  if (Array.isArray(value.messages)) {
    const parts = value.messages
      .map((message) => {
        if (typeof message === "string") return comparableText(message);
        if (!isRecord(message)) return null;
        return firstComparable(message, ["content", "text", "prompt"]);
      })
      .filter((part): part is string => part !== null);
    if (parts.length > 0) return parts.join("\n");
  }
  return null;
}

function canonicalSplit(value: unknown): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const split = String(value).trim().toLowerCase().replace(/[\s_]+/g, "-");
  if (split.length === 0) return null;
  return SPLIT_ALIASES[split] ?? split;
}

function nestedRecord(value: unknown, key: string): Record<string, unknown> | null {
  return isRecord(value) && isRecord(value[key]) ? value[key] : null;
}

function datasetSplit(data: unknown): string | null {
  if (!isRecord(data)) return null;
  for (const record of [data, nestedRecord(data, "dataset"), nestedRecord(data, "metadata")]) {
    if (record === null) continue;
    for (const key of ["split", "datasetSplit"] as const) {
      const split = canonicalSplit(record[key]);
      if (split !== null) return split;
    }
  }
  return null;
}

function splitIds(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((item) => {
      if (typeof item === "string" || typeof item === "number") return [String(item)];
      if (isRecord(item) && meaningful(item.id)) return [String(item.id)];
      return [];
    });
  }
  if (isRecord(value)) {
    if (Array.isArray(value.ids)) return splitIds(value.ids);
    if (Array.isArray(value.cases)) return splitIds(value.cases);
  }
  return [];
}

function declaredSplitMembership(data: unknown): Map<string, string> {
  const membership = new Map<string, string>();
  if (!isRecord(data)) return membership;
  const records = [
    data,
    nestedRecord(data, "dataset"),
    nestedRecord(data, "metadata"),
    nestedRecord(data, "splits"),
    isRecord(data.split) ? data.split : null,
  ];
  for (const record of records) {
    if (record === null) continue;
    for (const [key, split] of [
      ["fixed", "fixed"],
      ["fixedSplit", "fixed"],
      ["fixedIds", "fixed"],
      ["rotating", "rotating"],
      ["rotatingSplit", "rotating"],
      ["rotatingIds", "rotating"],
    ] as const) {
      for (const id of splitIds(record[key])) {
        if (!membership.has(id)) membership.set(id, split);
      }
    }
  }
  return membership;
}

function caseSplit(
  record: Record<string, unknown>,
  id: string,
  fallback: string | null,
  membership: ReadonlyMap<string, string>,
): string {
  for (const key of ["split", "datasetSplit", "splitName"] as const) {
    const split = canonicalSplit(record[key]);
    if (split !== null) return split;
  }
  if (record.fixed === true) return "fixed";
  if (record.rotating === true) return "rotating";
  const member = membership.get(id);
  if (member !== undefined) return member;
  return fallback ?? "unknown";
}

function caseId(record: Record<string, unknown>, index: number): string {
  const raw = record.id;
  if ((typeof raw === "string" && raw.trim().length > 0) || typeof raw === "number") return String(raw).trim();
  return `case-${index + 1}`;
}

function normalizeIdentifier(value: string): string {
  return value.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");
}

function extractIdentifiers(record: Record<string, unknown>): Array<SplitHygieneIdentifier & { normalized: string }> {
  const found = new Map<string, SplitHygieneIdentifier & { normalized: string }>();
  const add = (kind: string, value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) add(kind, item);
      return;
    }
    if (isRecord(value)) {
      for (const key of NESTED_IDENTIFIER_FIELDS) {
        if (Object.prototype.hasOwnProperty.call(value, key)) add(`${kind}.${key}`, value[key]);
      }
      return;
    }
    if (typeof value !== "string" && typeof value !== "number") return;
    const original = String(value).trim();
    if (original.length === 0) return;
    const normalized = normalizeIdentifier(original);
    const key = `${kind}\u0000${normalized}`;
    if (!found.has(key)) found.set(key, { kind, value: original, normalized });
  };
  for (const field of IDENTIFIER_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(record, field)) add(field, record[field]);
  }
  return [...found.values()].sort((left, right) => (
    left.kind.localeCompare(right.kind) || left.normalized.localeCompare(right.normalized)
  ));
}

function collectCases(data: unknown): { records: unknown[]; fallbackSplit: string | null; membership: Map<string, string> } {
  if (Array.isArray(data)) return { records: data, fallbackSplit: null, membership: new Map() };
  if (!isRecord(data)) return { records: [], fallbackSplit: null, membership: new Map() };
  const records = CASE_COLLECTION_KEYS.flatMap((key) => Array.isArray(data[key]) ? data[key] as unknown[] : []);
  return {
    records,
    fallbackSplit: datasetSplit(data),
    membership: declaredSplitMembership(data),
  };
}

function orderedPair(left: CaseRecord, right: CaseRecord): [CaseRecord, CaseRecord] {
  if (
    left.id < right.id
    || (left.id === right.id && (left.split < right.split || (left.split === right.split && left.index <= right.index)))
  ) return [left, right];
  return [right, left];
}

function compareFindings(left: SplitHygieneFinding, right: SplitHygieneFinding): number {
  return (
    (left.caseIds[0] ?? "").localeCompare(right.caseIds[0] ?? "")
    || (left.caseIds[1] ?? "").localeCompare(right.caseIds[1] ?? "")
    || RULE_ORDER[left.rule] - RULE_ORDER[right.rule]
    || (left.identifier?.kind ?? "").localeCompare(right.identifier?.kind ?? "")
    || (left.identifier?.value ?? "").localeCompare(right.identifier?.value ?? "")
    || (right.similarity ?? 0) - (left.similarity ?? 0)
  );
}

/**
 * Analyze prompt and explicit provenance overlap across dataset splits.
 * Missing split metadata becomes `unknown`, never a clean result. Duplicate
 * prompts or identifiers inside one known split are not cross-split leakage.
 * 分析数据集不同 split 之间的 prompt 与显式来源标识重叠。
 * 缺失 split 元数据记为 `unknown`，绝不当作干净；同一已知 split 内的
 * 重复 prompt 或标识不算跨 split 泄漏。
 */
export function analyzeSplitHygiene(data: unknown): SplitHygieneReport {
  const collected = collectCases(data);
  const cases: CaseRecord[] = [];
  for (const [index, raw] of collected.records.entries()) {
    if (!isRecord(raw)) continue;
    const id = caseId(raw, index);
    const prompt = extractPrompt(raw);
    const normalizedPrompt = prompt === null ? null : normalizePrompt(prompt);
    cases.push({
      index,
      id,
      split: caseSplit(raw, id, collected.fallbackSplit, collected.membership),
      normalizedPrompt,
      shingles: normalizedPrompt === null ? new Set() : promptShingles(normalizedPrompt),
      identifiers: extractIdentifiers(raw),
    });
  }

  const findings: SplitHygieneFinding[] = [];
  const unknown = cases.filter((item) => item.split === "unknown");
  for (const item of unknown) {
    findings.push({
      severity: "warn",
      rule: "case.missing_split",
      caseIds: [item.id],
      splits: ["unknown"],
      message: `Case "${item.id}" has no split metadata; treated as unknown, not as clean.`,
    });
  }

  let crossSplitPairs = 0;
  for (let leftIndex = 0; leftIndex < cases.length; leftIndex += 1) {
    const left = cases[leftIndex]!;
    if (left.split === "unknown") continue;
    for (let rightIndex = leftIndex + 1; rightIndex < cases.length; rightIndex += 1) {
      const right = cases[rightIndex]!;
      if (right.split === "unknown" || right.split === left.split) continue;
      crossSplitPairs += 1;
      const [first, second] = orderedPair(left, right);
      if (first.normalizedPrompt !== null && second.normalizedPrompt !== null) {
        if (first.normalizedPrompt === second.normalizedPrompt) {
          findings.push({
            severity: "error",
            rule: "case.exact_prompt_cross_split",
            caseIds: [first.id, second.id],
            splits: [first.split, second.split],
            message: `Normalized prompts for "${first.id}" (${first.split}) and "${second.id}" (${second.split}) are identical across splits.`,
          });
          continue;
        }
        const similarity = jaccardSimilarity(first.shingles, second.shingles);
        if (similarity >= NEAR_DUPLICATE_THRESHOLD) {
          findings.push({
            severity: "warn",
            rule: "case.near_duplicate_prompt_cross_split",
            caseIds: [first.id, second.id],
            splits: [first.split, second.split],
            similarity: Number(similarity.toFixed(3)),
            message: `Prompts for "${first.id}" (${first.split}) and "${second.id}" (${second.split}) are near-duplicates across splits (8-gram Jaccard ${similarity.toFixed(3)} >= ${NEAR_DUPLICATE_THRESHOLD.toFixed(3)}).`,
          });
        }
      }
    }
  }

  const identifierGroups = new Map<string, {
    kind: string;
    normalized: string;
    values: Set<string>;
    cases: CaseRecord[];
  }>();
  for (const item of cases) {
    if (item.split === "unknown") continue;
    for (const identifier of item.identifiers) {
      const key = `${identifier.kind}\u0000${identifier.normalized}`;
      const group = identifierGroups.get(key) ?? {
        kind: identifier.kind,
        normalized: identifier.normalized,
        values: new Set<string>(),
        cases: [],
      };
      group.values.add(identifier.value);
      group.cases.push(item);
      identifierGroups.set(key, group);
    }
  }
  const groups = [...identifierGroups.values()].sort((left, right) => (
    left.kind.localeCompare(right.kind) || left.normalized.localeCompare(right.normalized)
  ));
  for (const group of groups) {
    const members = [...group.cases].sort((left, right) => (
      left.id.localeCompare(right.id) || left.split.localeCompare(right.split) || left.index - right.index
    ));
    const value = [...group.values].sort((left, right) => left.localeCompare(right))[0] ?? group.normalized;
    for (let leftIndex = 0; leftIndex < members.length; leftIndex += 1) {
      const left = members[leftIndex]!;
      for (let rightIndex = leftIndex + 1; rightIndex < members.length; rightIndex += 1) {
        const right = members[rightIndex]!;
        if (left.split === right.split) continue;
        const [first, second] = orderedPair(left, right);
        findings.push({
          severity: "error",
          rule: "case.shared_identifier_cross_split",
          caseIds: [first.id, second.id],
          splits: [first.split, second.split],
          identifier: { kind: group.kind, value },
          message: `Cases "${first.id}" (${first.split}) and "${second.id}" (${second.split}) share ${group.kind} identifier "${value}" across splits.`,
        });
      }
    }
  }

  findings.sort(compareFindings);
  const exactPromptDuplicates = findings.filter((finding) => finding.rule === "case.exact_prompt_cross_split").length;
  const nearPromptDuplicates = findings.filter((finding) => finding.rule === "case.near_duplicate_prompt_cross_split").length;
  const sharedIdentifiers = findings.filter((finding) => finding.rule === "case.shared_identifier_cross_split").length;
  const missingSplits = findings.filter((finding) => finding.rule === "case.missing_split").length;
  const errors = findings.filter((finding) => finding.severity === "error").length;
  const warnings = findings.filter((finding) => finding.severity === "warn").length;
  return {
    findings,
    summary: {
      cases: cases.length,
      knownSplitCases: cases.length - unknown.length,
      unknownSplitCases: unknown.length,
      crossSplitPairs,
      exactPromptDuplicates,
      nearPromptDuplicates,
      sharedIdentifiers,
      missingSplits,
      errors,
      warnings,
      findings: findings.length,
      clean: findings.length === 0,
    },
  };
}

export const auditSplitHygiene = analyzeSplitHygiene;

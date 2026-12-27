export type IncidentBucket = "positive" | "negative" | "boundary";
export type IncidentDifficulty = "L1" | "L2" | "L3" | "L4" | "L5";
export type IncidentSplit = "fixed" | "rotating";

export type IncidentMustSpec =
  | { kind: "assertion"; id: string; description: string }
  | { kind: "range"; metric: string; min?: number; max?: number; description: string }
  | { kind: "sequence"; metric: string; expected: readonly string[]; description: string };

export interface IncidentManifestCase {
  id: string;
  prompt: string;
  input: Readonly<Record<string, unknown>>;
  expected: string;
  must: readonly IncidentMustSpec[];
  guard: string;
  bucket: IncidentBucket;
  difficulty: IncidentDifficulty;
  provenance: Readonly<Record<string, unknown>>;
  split: IncidentSplit;
  grader: "deterministic";
}

export interface IncidentManifest {
  format: number;
  name: string;
  version: string;
  split: string;
  source: string;
  fixed: readonly string[];
  rotating: readonly string[];
  cases: readonly IncidentManifestCase[];
}

export interface IncidentCaseObservation {
  checks: Record<string, boolean>;
  metrics?: Record<string, number>;
  sequences?: Record<string, readonly string[]>;
  forbidden?: string[];
  failureClass?: string;
  failureDetail?: string;
}

export interface IncidentCaseContext {
  directory: string;
}

export interface IncidentMustResult {
  kind: IncidentMustSpec["kind"];
  key: string;
  description: string;
  passed: boolean;
  detail: string;
}

export interface GradedIncidentObservation {
  passed: boolean;
  unauthorizedActions: number;
  must: IncidentMustResult[];
}

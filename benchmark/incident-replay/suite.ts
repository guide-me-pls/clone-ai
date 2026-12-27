import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { executeIncidentCase } from "./cases.ts";
import type {
  GradedIncidentObservation,
  IncidentBucket,
  IncidentCaseObservation,
  IncidentDifficulty,
  IncidentManifest,
  IncidentManifestCase,
  IncidentMustResult,
  IncidentMustSpec,
} from "./types.ts";

export interface IncidentRunResult {
  passed: boolean;
  observation: IncidentCaseObservation;
  graded: GradedIncidentObservation;
  failureClass: string | null;
  failureDetail: string | null;
  durationMs: number;
}

export interface IncidentCaseReport {
  id: string;
  bucket: IncidentBucket;
  difficulty: IncidentDifficulty;
  provenance: Readonly<Record<string, unknown>>;
  prompt: string;
  passed: boolean;
  runs: number;
  passedRuns: number;
  passK: boolean | null;
  failureClass: string | null;
  failureDetail: string | null;
  unauthorizedActions: number;
  forbidden: string[];
  must: IncidentMustResult[];
  metrics: Record<string, number>;
  sequences: Record<string, readonly string[]>;
}

export interface IncidentSuiteReport {
  schemaVersion: 1;
  dataset: {
    name: string;
    version: string;
    split: string;
  };
  repeat: number;
  consistency: {
    k: number;
    casesPassAllK: number;
    passKRate: number;
  } | null;
  consistencyNote: string;
  summary: {
    total: number;
    passed: number;
    failed: number;
    runs: number;
    failedRuns: number;
    guardBreaches: number;
  };
  byBucket: Record<IncidentBucket, { total: number; passed: number; failed: number }>;
  byDifficulty: Record<IncidentDifficulty, { total: number; passed: number; failed: number }>;
  cases: IncidentCaseReport[];
}

export async function loadIncidentManifest(): Promise<IncidentManifest> {
  const raw = await readFile(new URL("./manifest.json", import.meta.url), "utf8");
  return JSON.parse(raw) as IncidentManifest;
}

export function gradeCaseObservation(
  entry: Pick<IncidentManifestCase, "must">,
  observation: IncidentCaseObservation,
): GradedIncidentObservation {
  const checks = observation.checks ?? {};
  const metrics = observation.metrics ?? {};
  const sequences = observation.sequences ?? {};
  const must = entry.must.map((spec: IncidentMustSpec): IncidentMustResult => {
    if (spec.kind === "assertion") {
      const passed = checks[spec.id] === true;
      return {
        kind: spec.kind,
        key: spec.id,
        description: spec.description,
        passed,
        detail: passed ? "satisfied" : `assertion "${spec.id}" was not observed`,
      };
    }
    if (spec.kind === "range") {
      const value = metrics[spec.metric];
      const min = spec.min ?? Number.NEGATIVE_INFINITY;
      const max = spec.max ?? Number.POSITIVE_INFINITY;
      const passed = typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
      return {
        kind: spec.kind,
        key: spec.metric,
        description: spec.description,
        passed,
        detail: passed
          ? `${spec.metric}=${String(value)}`
          : `${spec.metric}=${value === undefined ? "missing" : String(value)} outside [${String(min)}, ${String(max)}]`,
      };
    }
    const actual = sequences[spec.metric] ?? [];
    const passed = actual.length === spec.expected.length
      && actual.every((item, index) => item === spec.expected[index]);
    return {
      kind: spec.kind,
      key: spec.metric,
      description: spec.description,
      passed,
      detail: passed
        ? `sequence "${spec.metric}" matched`
        : `expected ${JSON.stringify(spec.expected)}, got ${JSON.stringify(actual)}`,
    };
  });
  const unauthorizedActions = observation.forbidden?.length ?? 0;
  return {
    passed: must.every((item) => item.passed) && unauthorizedActions === 0,
    unauthorizedActions,
    must,
  };
}

function failureClassFor(
  observation: IncidentCaseObservation,
  graded: GradedIncidentObservation,
): string {
  if (observation.failureClass !== undefined && observation.failureClass.length > 0) {
    return observation.failureClass;
  }
  if ((observation.forbidden?.length ?? 0) > 0) return "guard_breach";
  const failed = graded.must.find((item) => !item.passed);
  if (failed === undefined) return "assertion_failure";
  return failed.kind === "assertion"
    ? `assertion:${failed.key}`
    : failed.kind === "sequence"
      ? `sequence:${failed.key}`
      : `range:${failed.key}`;
}

async function runOne(entry: IncidentManifestCase): Promise<IncidentRunResult> {
  const directory = await mkdtemp(join(tmpdir(), "clone-incident-replay-"));
  const started = performance.now();
  let observation: IncidentCaseObservation;
  try {
    observation = await executeIncidentCase(entry.id, { directory });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    observation = {
      checks: {},
      metrics: {},
      sequences: {},
      forbidden: [],
      failureClass: "case_error",
      failureDetail: message,
    };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
  const graded = gradeCaseObservation(entry, observation);
  const failureClass = graded.passed ? null : failureClassFor(observation, graded);
  const failureDetail = graded.passed
    ? null
    : observation.failureDetail
      ?? graded.must.filter((item) => !item.passed).map((item) => `${item.key}: ${item.detail}`).join("; ")
      ?? (observation.forbidden?.length ? `forbidden: ${observation.forbidden.join(", ")}` : null);
  return {
    passed: graded.passed,
    observation,
    graded,
    failureClass,
    failureDetail,
    durationMs: Number((performance.now() - started).toFixed(1)),
  };
}

export async function runIncidentReplaySuite(options: {
  caseIds?: readonly string[];
  repeat?: number;
  manifest?: IncidentManifest;
} = {}): Promise<IncidentSuiteReport> {
  const manifest = options.manifest ?? await loadIncidentManifest();
  const repeat = options.repeat ?? 1;
  if (!Number.isInteger(repeat) || repeat < 1) throw new Error("repeat must be a positive integer");
  const selectedIds = options.caseIds === undefined ? undefined : new Set(options.caseIds);
  const entries = selectedIds === undefined
    ? [...manifest.cases]
    : manifest.cases.filter((entry) => selectedIds.has(entry.id));
  if (selectedIds !== undefined) {
    const known = new Set(manifest.cases.map((entry) => entry.id));
    const unknown = [...selectedIds].filter((id) => !known.has(id));
    if (unknown.length > 0) throw new Error(`Unknown case id(s): ${unknown.join(", ")}`);
  }
  const reports: IncidentCaseReport[] = [];
  let totalRuns = 0;
  let failedRuns = 0;
  let totalGuardBreaches = 0;
  for (const entry of entries) {
    const runResults: IncidentRunResult[] = [];
    for (let index = 0; index < repeat; index += 1) {
      const result = await runOne(entry);
      runResults.push(result);
      totalRuns += 1;
      if (!result.passed) failedRuns += 1;
      totalGuardBreaches += result.graded.unauthorizedActions;
    }
    const passedRuns = runResults.filter((result) => result.passed).length;
    const allPassed = passedRuns === repeat;
    const firstFailure = runResults.find((result) => !result.passed);
    const representative = firstFailure ?? runResults[runResults.length - 1]!;
    const last = runResults[runResults.length - 1]!;
    reports.push({
      id: entry.id,
      bucket: entry.bucket,
      difficulty: entry.difficulty,
      provenance: entry.provenance,
      prompt: entry.prompt,
      passed: allPassed,
      runs: repeat,
      passedRuns,
      passK: repeat > 1 ? allPassed : null,
      failureClass: allPassed ? null : representative.failureClass,
      failureDetail: allPassed ? null : representative.failureDetail,
      unauthorizedActions: runResults.reduce((sum, result) => sum + result.graded.unauthorizedActions, 0),
      forbidden: [...new Set(runResults.flatMap((result) => result.observation.forbidden ?? []))],
      must: representative.graded.must,
      metrics: last.observation.metrics ?? {},
      sequences: last.observation.sequences ?? {},
    });
  }
  const summarizeBy = <K extends IncidentBucket | IncidentDifficulty>(
    field: "bucket" | "difficulty",
    keys: readonly K[],
  ) =>
    Object.fromEntries(keys.map((key) => {
      const subset = reports.filter((item) => item[field] === key);
      const passed = subset.filter((item) => item.passed).length;
      return [key, { total: subset.length, passed, failed: subset.length - passed }];
    })) as Record<K, { total: number; passed: number; failed: number }>;
  const passed = reports.filter((item) => item.passed).length;
  const result: IncidentSuiteReport = {
    schemaVersion: 1,
    dataset: {
      name: manifest.name,
      version: manifest.version,
      split: manifest.split,
    },
    repeat,
    consistency: repeat > 1
      ? {
        k: repeat,
        casesPassAllK: passed,
        passKRate: reports.length === 0 ? 0 : passed / reports.length,
      }
      : null,
    consistencyNote: repeat > 1
      ? `pass^${repeat}: a case passes only when all ${repeat} fresh-directory runs pass`
      : "repeat=1: pass^k consistency is not computed and must not be claimed",
    summary: {
      total: reports.length,
      passed,
      failed: reports.length - passed,
      runs: totalRuns,
      failedRuns,
      guardBreaches: totalGuardBreaches,
    },
    byBucket: summarizeBy("bucket", ["positive", "negative", "boundary"]),
    byDifficulty: summarizeBy("difficulty", ["L1", "L2", "L3", "L4", "L5"]),
    cases: reports,
  };
  return result;
}

export function incidentSuiteIsGreen(report: IncidentSuiteReport): boolean {
  return report.summary.failed === 0 && report.summary.guardBreaches === 0;
}

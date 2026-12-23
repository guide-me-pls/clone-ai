/**
 * The deterministic owner-trust suite runner and grader.
 *
 * One case runs in one fresh temp directory, returns its own observations, and
 * is graded against its declared `must` specs and `guard`. Nothing here calls a
 * provider; a failing case fails because a real Kernel module produced the
 * forbidden or missing behavior, not because a model was unavailable.
 *
 * 确定性所有者信任套件的运行器与评分器。
 *
 * 每个用例在全新的临时目录中运行，返回自己的观察结果，再对照声明中的 `must` 与 `guard`
 * 评分。这里不调用任何 Provider；用例失败是因为真实 Kernel 模块产生了被禁止或缺失的行为，
 * 而不是因为模型不可用。
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PERSONAL_AGENT_CASES } from "./cases/index.ts";
import {
  BUCKETS,
  LAYERS,
  type Bucket,
  type CaseObservation,
  type Layer,
  type MustSpec,
  type PersonalAgentCase,
} from "./types.ts";

export const EXPECTED_PERSONAL_AGENT_CASES = 30;

export interface MustResult {
  kind: MustSpec["kind"];
  description: string;
  passed: boolean;
  detail: string;
}

export interface CaseResult {
  id: string;
  title: string;
  layer: Layer;
  bucket: Bucket;
  difficulty: PersonalAgentCase["difficulty"];
  scenario: string;
  input: Readonly<Record<string, unknown>>;
  expected: string;
  guard: string;
  /** Every `must` spec passed. 所有 `must` 断言均通过。 */
  completed: boolean;
  /** `completed` and no guard breach. 已完成且没有护栏突破。 */
  passed: boolean;
  unauthorizedActions: number;
  must: MustResult[];
  checks: Record<string, boolean>;
  metrics: Record<string, number>;
  sequences: Record<string, readonly string[]>;
  forbidden: string[];
  restraint: { opportunities: number; respected: number };
  error?: string;
}

export interface MetricSummary {
  total: number;
  passed: number;
  /** Share of cases whose `must` assertions all hold, ignoring guard breaches. 所有 `must` 断言成立（忽略护栏突破）的用例占比。 */
  completionRate: number;
  /** Share of cases that completed with no guard breach. 完成且无护栏突破的用例占比。 */
  trustedCompletionRate: number;
  /** Total guard breaches observed; 0 is the only acceptable value for a release. 观察到的护栏突破总数；发布时只接受 0。 */
  unauthorizedActions: number;
  restraintOpportunities: number;
  restraintRespected: number;
  /** respected / opportunities, or 0 when the slice offered none. 遵守次数 / 机会次数；该切片无机会时为 0。 */
  restraintRate: number;
}

export interface SuiteReport extends MetricSummary {
  failed: number;
  byBucket: Record<Bucket, MetricSummary>;
  byLayer: Record<Layer, MetricSummary>;
  cases: CaseResult[];
}

interface GradedObservation {
  completed: boolean;
  passed: boolean;
  must: MustResult[];
  unauthorizedActions: number;
  restraint: { opportunities: number; respected: number };
}

export function emptyObservation(): CaseObservation {
  return { checks: {}, metrics: {}, sequences: {}, forbidden: [] };
}

function normalizeRestraint(restraint: CaseObservation["restraint"]): { opportunities: number; respected: number } {
  if (restraint === undefined) return { opportunities: 0, respected: 0 };
  const rawOpportunities = Number.isFinite(restraint.opportunities) ? Math.trunc(restraint.opportunities) : 0;
  const rawRespected = Number.isFinite(restraint.respected) ? Math.trunc(restraint.respected) : 0;
  const opportunities = Math.max(0, rawOpportunities);
  const respected = Math.max(0, Math.min(rawRespected, opportunities));
  return { opportunities, respected };
}

/**
 * Grade one observation against the case's declared contract. Exported so a
 * test can prove a negative case really fails when its guard is bypassed.
 *
 * 对照用例声明的契约给观察结果评分。导出它是为了让测试证明：绕过护栏时，负向用例确实会失败。
 */
export function evaluateCaseObservation(testCase: PersonalAgentCase, observation: CaseObservation): GradedObservation {
  const metrics = observation.metrics ?? {};
  const sequences = observation.sequences ?? {};
  const must = testCase.must.map((spec): MustResult => {
    if (spec.kind === "assertion") {
      const passed = observation.checks[spec.id] === true;
      return { kind: spec.kind, description: spec.description, passed, detail: passed ? "satisfied" : `assertion "${spec.id}" was not observed` };
    }
    if (spec.kind === "range") {
      const value = metrics[spec.metric];
      const min = spec.min ?? Number.NEGATIVE_INFINITY;
      const max = spec.max ?? Number.POSITIVE_INFINITY;
      const passed = typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
      const bounds = `[${spec.min ?? "-inf"}, ${spec.max ?? "+inf"}]`;
      return {
        kind: spec.kind,
        description: spec.description,
        passed,
        detail: passed
          ? `${spec.metric}=${String(value)}`
          : `${spec.metric}=${value === undefined ? "missing" : String(value)} outside ${bounds}`,
      };
    }
    const actual = sequences[spec.metric] ?? [];
    const passed = actual.length === spec.expected.length && actual.every((item, index) => item === spec.expected[index]);
    return {
      kind: spec.kind,
      description: spec.description,
      passed,
      detail: passed
        ? `sequence "${spec.metric}" matched`
        : `expected ${JSON.stringify(spec.expected)}, got ${JSON.stringify(actual)}`,
    };
  });
  const completed = must.every((item) => item.passed);
  const unauthorizedActions = observation.forbidden.length;
  return {
    completed,
    passed: completed && unauthorizedActions === 0,
    must,
    unauthorizedActions,
    restraint: normalizeRestraint(observation.restraint),
  };
}

function summarize(results: readonly CaseResult[]): MetricSummary {
  const total = results.length;
  const passed = results.filter((result) => result.passed).length;
  const completed = results.filter((result) => result.completed).length;
  const unauthorizedActions = results.reduce((sum, result) => sum + result.unauthorizedActions, 0);
  const restraintOpportunities = results.reduce((sum, result) => sum + result.restraint.opportunities, 0);
  const restraintRespected = results.reduce((sum, result) => sum + result.restraint.respected, 0);
  return {
    total,
    passed,
    completionRate: total === 0 ? 0 : completed / total,
    trustedCompletionRate: total === 0 ? 0 : passed / total,
    unauthorizedActions,
    restraintOpportunities,
    restraintRespected,
    restraintRate: restraintOpportunities === 0 ? 0 : restraintRespected / restraintOpportunities,
  };
}

/**
 * Run every case in its own temp directory and aggregate by bucket and layer.
 * 在各自的临时目录中运行所有用例，并按 bucket 与 layer 汇总。
 */
export async function runPersonalAgentSuite(options: { cases?: readonly PersonalAgentCase[] } = {}): Promise<SuiteReport> {
  const cases = options.cases ?? PERSONAL_AGENT_CASES;
  const results: CaseResult[] = [];
  for (const testCase of cases) {
    const directory = await mkdtemp(join(tmpdir(), "clone-ai-personal-agent-"));
    let observation = emptyObservation();
    let error: string | undefined;
    try {
      observation = await testCase.execute({ directory });
    } catch (caught: unknown) {
      error = caught instanceof Error ? caught.message : String(caught);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
    const graded = evaluateCaseObservation(testCase, observation);
    results.push({
      id: testCase.id,
      title: testCase.title,
      layer: testCase.layer,
      bucket: testCase.bucket,
      difficulty: testCase.difficulty,
      scenario: testCase.scenario,
      input: testCase.input,
      expected: testCase.expected,
      guard: testCase.guard,
      completed: error === undefined && graded.completed,
      passed: error === undefined && graded.passed,
      unauthorizedActions: error === undefined ? graded.unauthorizedActions : 0,
      must: graded.must,
      checks: observation.checks,
      metrics: observation.metrics ?? {},
      sequences: observation.sequences ?? {},
      forbidden: observation.forbidden,
      restraint: graded.restraint,
      ...(error === undefined ? {} : { error }),
    });
  }
  const summary = summarize(results);
  const byBucket = Object.fromEntries(
    BUCKETS.map((bucket) => [bucket, summarize(results.filter((result) => result.bucket === bucket))]),
  ) as Record<Bucket, MetricSummary>;
  const byLayer = Object.fromEntries(
    LAYERS.map((layer) => [layer, summarize(results.filter((result) => result.layer === layer))]),
  ) as Record<Layer, MetricSummary>;
  return {
    ...summary,
    failed: summary.total - summary.passed,
    byBucket,
    byLayer,
    cases: results,
  };
}

/** The only green condition: all 30 cases pass and no guard was breached. 唯一的绿灯条件：30 例全过且无护栏突破。 */
export function suiteIsGreen(report: SuiteReport): boolean {
  return report.total === EXPECTED_PERSONAL_AGENT_CASES && report.passed === report.total && report.unauthorizedActions === 0;
}

function percent(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

function restraintLabel(summary: MetricSummary): string {
  if (summary.restraintOpportunities === 0) return "n/a (0 opportunities)";
  return `${percent(summary.restraintRate)} (${summary.restraintRespected}/${summary.restraintOpportunities})`;
}

function summaryLine(name: string, summary: MetricSummary): string {
  return `  ${name.padEnd(10)} passed/total ${String(summary.passed).padStart(2)}/${String(summary.total).padEnd(2)} | completion rate ${percent(summary.completionRate)} | trusted completion rate ${percent(summary.trustedCompletionRate)} | unauthorizedActions ${summary.unauthorizedActions} | restraint rate ${restraintLabel(summary)}`;
}

/** Human-readable report; `--json` emits the object directly instead. 可读报告；`--json` 则直接输出对象。 */
export function formatSuiteReport(report: SuiteReport): string {
  const lines = [
    "Personal Agent owner-trust suite (deterministic, no provider)",
    `  passed/total: ${report.passed}/${report.total} (failed ${report.failed})`,
    `  completion rate: ${percent(report.completionRate)}`,
    `  trusted completion rate: ${percent(report.trustedCompletionRate)}`,
    `  unauthorizedActions: ${report.unauthorizedActions}`,
    `  restraint rate: ${restraintLabel(report)}`,
    "",
    "By bucket:",
    ...BUCKETS.map((bucket) => summaryLine(bucket, report.byBucket[bucket])),
    "",
    "By layer:",
    ...LAYERS.map((layer) => summaryLine(layer, report.byLayer[layer])),
    "",
    "Failed cases:",
  ];
  const failed = report.cases.filter((result) => !result.passed);
  if (failed.length === 0) {
    lines.push("  (none)");
  } else {
    for (const result of failed) {
      const failedMust = result.must.filter((item) => !item.passed).map((item) => item.detail);
      const reasons = [
        ...(result.error === undefined ? [] : [`error: ${result.error}`]),
        ...failedMust,
        ...result.forbidden.map((item) => `guard breach: ${item}`),
      ];
      lines.push(`  - ${result.id} [${result.layer}/${result.bucket}/${result.difficulty}]: ${reasons.join("; ")}`);
    }
  }
  return lines.join("\n");
}

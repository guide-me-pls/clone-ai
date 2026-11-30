#!/usr/bin/env node
/**
 * Grader calibration against owner labels.
 *
 * Usage:
 *   CLONE_AI_BENCH_MAIN_MODEL=<id> npm run eval:judge -- --judge real|inverted|always-pass [--repeat 3] [--home <dir>] [--min-labels 10] [--max-calls 20] [--out <file>]
 *
 * Three graders are scored on the same labeled set:
 *   G0 — the system status (completed = pass);
 *   G1 — the journaled artifact-judge verdicts (verification.judged; accept = pass);
 *   G2 — the rubric judge, which sees only the objective and the evidence.
 *
 * The scored set is every labeled run the system gave a verdict on: completed,
 * failed and cancelled (cancelled is a system fail for G0). A label on a run
 * in waiting_review is kept and counted but not scored — the system deferred
 * the decision to the owner — and the head of the report says so, so the
 * report and `audit-label --status` always account for the same labels.
 *
 * `--judge inverted` is a canary: it flips the rubric judge, so a report that
 * trusts it is wrong and the reading test fails. `--judge always-pass` passes
 * everything, so every owner fail becomes a false pass. `--judge real` calls
 * the configured endpoint, never more than `--max-calls` times.
 *
 * Exit code: 0 when every grader is TRUSTED or ADVISORY, 1 when any grader is
 * UNTRUSTED, 2 when there are too few labels to score.
 *
 * 对照所有者标注的评分器校准。
 *
 * 三个评分器在同一组标注上打分：
 *   G0——系统状态（completed = 通过）；
 *   G1——Journal 里的产物裁判判定（verification.judged；accept = 通过）；
 *   G2——评分标准裁判，它只看目标与证据。
 *
 * 被打分的集合是系统给出过判定的每一个已标注 Run：completed、failed 与 cancelled（对 G0 而言
 * cancelled 是失败）。waiting_review 的 Run 上的标注会被保留、被计数，但不被打分——系统把决定
 * 交给了所有者——报告开头会说明这一点，因此报告与 `audit-label --status` 对同一批标注的交代
 * 总是一致。
 *
 * `--judge inverted` 是金丝雀：它把评分标准裁判反过来，因此一份信任它的报告是错的，
 * 读报告的测试会失败。`--judge always-pass` 全部放行，于是每个所有者的失败都成了误放行。
 * `--judge real` 调用已配置的端点，从不超过 `--max-calls` 次。
 *
 * 退出码：每个评分器都是 TRUSTED 或 ADVISORY 时为 0；任一评分为 UNTRUSTED 时为 1；
 * 标注太少无法打分时为 2。
 */
import { writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

import { loadAudits } from "../src/audit/audit-service.ts";
import type { RunAuditRecord } from "../src/audit/run-audit.ts";
import { resolveClonePaths } from "../src/config/clone-home.ts";
import { createJournalStore } from "../src/core/sqlite-journal.ts";
import {
  TRUST_FALSE_PASS_TARGET,
  percent,
  round4,
  scoreGrader,
  trustRule,
  type GraderPair,
  type GraderScore,
  type TrustResult,
  type Verdict,
} from "../src/eval/agreement.ts";
import {
  alwaysPassJudge,
  invertRubricJudge,
  judgeWithRubric,
  majorityVote,
  rubricJudgeInput,
  type RubricJudge,
} from "../src/eval/grader-rubric.ts";
import { DEFERRED_STATUSES, LABELABLE_STATUSES } from "../scripts/audit-label.mjs";
import { requiredBenchmarkModel } from "./model-env.ts";

export type JudgeMode = "real" | "inverted" | "always-pass";

export interface GraderEntry {
  id: "G0" | "G1" | "G2";
  name: string;
  score: GraderScore;
  trust: TrustResult;
  /**
   * Labeled runs this grader was asked about and could not answer (an
   * unreachable or silent judge). They are left out of `score`: a judge that
   * did not speak neither agrees nor disagrees, and counting its silence as a
   * FAIL would hide the very failure the calibration exists to see.
   * 评分器被问到却答不上来的已标注 Run（裁判不可达或沉默）。它们不进 `score`：没有开口的
   * 裁判既不同意也不反对，把它的沉默记作 FAIL 会掩盖校准本身要揭示的那种失败。
   */
  unavailable: number;
}

/** Labeled runs left out of every score, grouped by status. 被所有评分排除的已标注 Run，按状态分组。 */
export interface UnscoredGroup {
  status: string;
  count: number;
  /** Why this status is not scored, in one sentence. 这个状态为何不打分，一句话。 */
  reason: string;
}

export interface CalibrationReport {
  judge: JudgeMode;
  repeat: number;
  /** Labeled runs in the scored set: the n every grader line starts from. 被打分集合中的已标注 Run：每个评分器行开头的 n。 */
  labeled: number;
  minLabels: number;
  sufficient: boolean;
  /**
   * Labeled runs no grader is scored on, with the reason. Printed in the head,
   * so `audit-label --status` and this report always account for the same
   * labels: scored, or named here.
   * 没有任何评分器对其打分的已标注 Run，附原因。打印在报告开头，因此 `audit-label --status`
   * 与本报告对同一批标注的交代总是一致：要么被打分，要么在这里被点名。
   */
  unscored: UnscoredGroup[];
  graders: GraderEntry[];
  /** Model calls the rubric judge made and the tokens they used. 评分标准裁判发起的模型调用次数及其 token。 */
  live: { calls: number; tokens: number };
}

export interface CalibrationOptions {
  judge: JudgeMode;
  /** Judgments per run for G2, decided by majority. G2 对每个 Run 的判定次数，以多数票决定。 */
  repeat?: number;
  /** Below this the report refuses to score. 低于此数报告拒绝打分。 */
  minLabels?: number;
  /** Injected in tests; the default is the live endpoint. 测试中注入；默认是真实端点。 */
  complete?: (prompt: string) => Promise<string>;
  /** Ceiling on live judge calls per run of this benchmark. 一次基准运行中真实裁判调用的上限。 */
  maxCalls?: number;
  seed?: number;
}

/**
 * The scored set: labeled, in a status the labeler accepts, and not deferred.
 * `completed`, `failed` and `cancelled` all carry a system verdict (cancelled
 * is a system fail for G0, as completed is a pass). `waiting_review` is the
 * one labelable status without a verdict — the system handed the decision to
 * the owner — so a label there is the verdict, not something to score. The
 * set is derived from the labeler's own sets so the two cannot drift.
 * 被打分的集合：已标注、处于标注器接受的状态、且不是等待复核。`completed`、`failed` 与
 * `cancelled` 都带有系统判定（对 G0 而言 cancelled 是失败，正如 completed 是通过）。
 * `waiting_review` 是唯一不带判定的可标注状态——系统把决定交给了所有者——因此那里的标注
 * 本身就是判定，而不是可打分的东西。该集合由标注器自己的集合推导而来，因此两者不会脱节。
 */
export function labeledSet(records: readonly RunAuditRecord[]): RunAuditRecord[] {
  return records.filter((record) => record.label !== undefined && LABELABLE_STATUSES.has(record.status) && !DEFERRED_STATUSES.has(record.status));
}

/**
 * Why a labeled run is not scored, by status. A deferred run has a label but
 * no system verdict to compare it with; any other status means the run moved
 * on after it was labeled (a deferred run resumed, for instance) and its
 * label waits for it to finish.
 * 已标注的 Run 为何不打分，按状态。等待复核的 Run 有标注却没有可对照的系统判定；其他状态
 * 意味着 Run 在被标注之后又动了起来（例如等待复核的 Run 被恢复），它的标注等它结束。
 */
function unscoredReason(status: string): string {
  return DEFERRED_STATUSES.has(status)
    ? "the system deferred it to review and gave no verdict, so the label is scored once the run is resolved"
    : "the run is not finished, so the label is scored once it finishes";
}

/** Every labeled run outside the scored set, so none is dropped silently. 被打分集合之外的每一个已标注 Run，使没有一个被悄悄丢弃。 */
export function unscoredLabeled(records: readonly RunAuditRecord[]): UnscoredGroup[] {
  const counts = new Map<string, number>();
  for (const record of records) {
    if (record.label === undefined || (LABELABLE_STATUSES.has(record.status) && !DEFERRED_STATUSES.has(record.status))) continue;
    counts.set(record.status, (counts.get(record.status) ?? 0) + 1);
  }
  return [...counts].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([status, count]) => ({ status, count, reason: unscoredReason(status) }));
}

/** A grader's verdict on one run, or `undefined` when it could not answer. 评分器对一条 Run 的判定；答不上来时为 `undefined`。 */
type Grade = (record: RunAuditRecord) => Verdict | undefined;

function pairs(records: readonly RunAuditRecord[], grade: Grade, filter: (record: RunAuditRecord) => boolean = () => true): GraderPair[] {
  return records.filter(filter).map((record) => ({ runId: record.runId, owner: record.label!.verdict, grader: grade(record)! }));
}

/**
 * Scores one grader and applies the trust rule. The rule's floor is the
 * statistical constant (59 owner-fail runs with zero false passes), not the
 * report's own `--min-labels`: ten labels are enough to print a number and
 * not enough to trust one. A grader that could not answer on some runs is at
 * best ADVISORY, and the sentence says so.
 * 给一个评分器打分并套用信任规则。规则的下限是统计常数（59 条所有者失败的 Run 且零误放行），
 * 而不是报告自己的 `--min-labels`：十条标注够打印一个数字，不够信任一个数字。在某些 Run 上
 * 答不上来的评分器至多是 ADVISORY，句子会说明这一点。
 */
function entry(id: "G0" | "G1" | "G2", name: string, rows: readonly GraderPair[], seed: number, unavailable: number): GraderEntry {
  const score = scoreGrader(rows, { seed });
  const trust = trustRule(score, { maxFalsePassRate: TRUST_FALSE_PASS_TARGET, minKappa: 0.7 });
  if (unavailable === 0 || trust.verdict === "UNTRUSTED") return { id, name, score, trust, unavailable };
  return {
    id,
    name,
    score,
    trust: { verdict: "ADVISORY", failed: [...(trust.verdict === "TRUSTED" ? [] : trust.failed), `${unavailable} judge call${unavailable === 1 ? "" : "s"} returned no verdict (unavailable)`] },
    unavailable,
  };
}

/** Scores the three graders over the labeled records. 在标注记录上给三个评分器打分。 */
export async function calibrate(records: readonly RunAuditRecord[], options: CalibrationOptions): Promise<CalibrationReport> {
  const repeat = Math.max(1, Math.floor(options.repeat ?? 1));
  const minLabels = options.minLabels ?? 10;
  const seed = options.seed ?? 20261130;
  const live = { calls: 0, tokens: 0 };
  const labeled = labeledSet(records);
  // Computed before the gate, so a short set still accounts for every label the owner wrote.
  // 在门槛之前计算，因此即使集合太小，所有者写下的每条标注也都有交代。
  const unscored = unscoredLabeled(records);
  if (labeled.length < minLabels) {
    return { judge: options.judge, repeat, labeled: labeled.length, minLabels, sufficient: false, unscored, graders: [], live };
  }

  // The real judge is the one the canaries wrap: inverted flips it, always-pass ignores it.
  // 真实裁判是金丝雀包装的那个：inverted 翻转它，always-pass 无视它。
  const real: RubricJudge = (input) => judgeWithRubric(input, options.complete ?? liveComplete(live, options.maxCalls ?? 20));
  const judge: RubricJudge = options.judge === "inverted" ? invertRubricJudge(real) : options.judge === "always-pass" ? alwaysPassJudge : real;
  const rubricPairs: GraderPair[] = [];
  let rubricUnavailable = 0;
  for (const record of labeled) {
    const verdicts = [];
    for (let attempt = 0; attempt < repeat; attempt += 1) verdicts.push(await judge(rubricJudgeInput(record)));
    const verdict = majorityVote(verdicts);
    // A majority that is unavailable has no verdict: the run is counted, not scored as a FAIL.
    // 多数票"不可用"就没有判定：这条 Run 被计数，而不是记作 FAIL。
    if (verdict.unavailable === true) {
      rubricUnavailable += 1;
      continue;
    }
    rubricPairs.push({ runId: record.runId, owner: record.label!.verdict, grader: verdict.decision });
  }
  const judged = labeled.filter((record) => record.judge !== undefined);
  const journalUnavailable = judged.filter((record) => record.judge?.unavailable === true).length;

  return {
    judge: options.judge,
    repeat,
    labeled: labeled.length,
    minLabels,
    sufficient: true,
    unscored,
    graders: [
      entry("G0", "system status", pairs(labeled, (record) => (record.status === "completed" ? "pass" : "fail")), seed, 0),
      entry("G1", "journaled judge", pairs(judged, (record) => (record.judge?.decision === "accept" ? "pass" : "fail"), (record) => record.judge?.unavailable !== true), seed, journalUnavailable),
      entry("G2", `rubric judge (${options.judge})`, rubricPairs, seed, rubricUnavailable),
    ],
    live,
  };
}

/**
 * The live completion: one chat call to `CLONE_AI_NATIVE_BASE_URL` with the
 * model from `CLONE_AI_BENCH_MAIN_MODEL`, capped so a mis-sized repeat cannot
 * spend the budget. Each call and its tokens are counted in `live`. The token
 * ceiling matches the production artifact judge: a reasoning model spends its
 * budget on hidden reasoning before the one-word answer, and a 64-token cap
 * returned `content: null` on every call in the first live run.
 * 真实补全：向 `CLONE_AI_NATIVE_BASE_URL` 发一次 chat 调用，模型取自
 * `CLONE_AI_BENCH_MAIN_MODEL`，带调用上限，使设错大小的重复花不掉预算。每次调用及其
 * token 都计入 `live`。token 上限与生产环境的产物裁判一致：推理模型会在给出单词回答之前
 * 把预算花在隐藏推理上，64 个 token 的上限在第一次真实运行里每次调用都返回 `content: null`。
 */
function liveComplete(live: { calls: number; tokens: number }, maxCalls = 20): (prompt: string) => Promise<string> {
  const baseUrl = process.env.CLONE_AI_NATIVE_BASE_URL?.trim().replace(/\/$/, "");
  if (baseUrl === undefined || baseUrl.length === 0) throw new Error("Set CLONE_AI_NATIVE_BASE_URL to the OpenAI-compatible endpoint.");
  const model = requiredBenchmarkModel();
  const apiKey = process.env.CLONE_AI_NATIVE_API_KEY?.trim();
  return async (prompt) => {
    if (live.calls >= maxCalls) throw new Error(`Live judge cap reached (${maxCalls} calls).`);
    live.calls += 1;
    const response = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(apiKey === undefined || apiKey.length === 0 ? {} : { authorization: `Bearer ${apiKey}` }) },
      body: JSON.stringify({ model, messages: [{ role: "user", content: prompt }], stream: false, max_tokens: 1024, reasoning_effort: "low" }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error(`the endpoint answered ${response.status}: ${detail.slice(0, 300)}`);
    }
    const body = await response.json() as { choices?: Array<{ message?: { content?: string | null } }>; usage?: { prompt_tokens?: number; completion_tokens?: number } };
    live.tokens += (body.usage?.prompt_tokens ?? 0) + (body.usage?.completion_tokens ?? 0);
    return body.choices?.[0]?.message?.content ?? "";
  };
}

/** A share or "n/a" when nothing was observed; the same form the trust sentence uses. 比例，或没有观测时的 "n/a"；与信任句使用同一形式。 */
function share(value: number | null): string {
  return value === null ? "n/a" : percent(value);
}

function interval(bounds: { lower: number; upper: number } | null): string {
  return bounds === null ? "n/a" : `[${(bounds.lower * 100).toFixed(1)}%, ${(bounds.upper * 100).toFixed(1)}%]`;
}

function signed(value: number | null): string {
  return value === null ? "n/a" : value.toFixed(2);
}

function signedInterval(bounds: { lower: number; upper: number } | null): string {
  return bounds === null ? "n/a" : `[${bounds.lower.toFixed(2)}, ${bounds.upper.toFixed(2)}]`;
}

/** One grader as one block of lines. 一个评分器输出一块行。 */
export function renderGrader(grader: GraderEntry): string {
  const { score, trust } = grader;
  const falsePasses = score.falsePasses === 0
    ? `false passes 0/${score.falsePassTrials}${score.falsePassUpperBound === null ? "" : ` (95% upper bound ${share(score.falsePassUpperBound)})`}`
    : `false passes ${score.falsePasses}/${score.falsePassTrials}`;
  const lines = [
    `${grader.id} ${grader.name} — n ${score.n}${grader.unavailable > 0 ? ` (${grader.unavailable} unavailable, not scored)` : ""}`,
    `  agreement ${share(score.agreement)} ${interval(score.agreementInterval)}  kappa ${signed(score.kappa)} ${signedInterval(score.kappaInterval)}`,
    `  ${falsePasses}  false fails ${score.falseFails}  recall pass ${share(score.recallPass)} fail ${share(score.recallFail)}`,
    `  confusion (rows owner, cols grader): pass/pass ${score.confusion.ownerPassGraderPass}  pass/fail ${score.confusion.ownerPassGraderFail}  fail/pass ${score.confusion.ownerFailGraderPass}  fail/fail ${score.confusion.ownerFailGraderFail}`,
    `  ${trust.verdict}${trust.failed.length === 0 ? "" : `: ${trust.failed.join("; ")}`}`,
  ];
  for (const disagreement of score.disagreements) {
    lines.push(`  disagreement ${disagreement.runId.slice(0, 8)}  owner ${disagreement.owner}  grader ${disagreement.grader}`);
  }
  return lines.join("\n");
}

/**
 * The line that accounts for labels no grader scored. Printed on both the
 * scored and the insufficient path, so the head plus this line always add up
 * to what `audit-label --status` counted.
 * 说明没有任何评分器打分的标注的那一行。打分路径与标注不足路径都打印，因此报告开头加上这一行
 * 总能对上 `audit-label --status` 数出的数。
 */
function renderUnscored(unscored: readonly UnscoredGroup[]): string | null {
  if (unscored.length === 0) return null;
  const total = unscored.reduce((sum, group) => sum + group.count, 0);
  return `${total} labeled run(s) not scored: ${unscored.map((group) => `${group.count} ${group.status} (${group.reason})`).join("; ")}`;
}

/** The whole report as text. 整份报告的文本形式。 */
export function renderReport(report: CalibrationReport): string {
  const head = `Grader calibration: ${report.labeled} labeled run(s); judge ${report.judge}; repeat ${report.repeat}`;
  const unscored = renderUnscored(report.unscored);
  if (!report.sufficient) {
    return [head, ...(unscored === null ? [] : [unscored]), `insufficient labels: ${report.labeled} labeled, ${report.minLabels} needed`].join("\n");
  }
  const blocks = report.graders.map((grader) => renderGrader(grader));
  const verdicts = report.graders.map((grader) => `${grader.id} ${grader.trust.verdict}`).join(", ");
  return [
    head,
    ...(unscored === null ? [] : [unscored]),
    ...blocks,
    `trust: ${verdicts}`,
    `live judge calls ${report.live.calls}, tokens ${report.live.tokens}`,
  ].join("\n");
}

function parseArgs(argv: readonly string[]): { judge: JudgeMode; repeat: number; minLabels: number; maxCalls: number; home?: string; out?: string; help: boolean } {
  const options: { judge: JudgeMode; repeat: number; minLabels: number; maxCalls: number; home?: string; out?: string; help: boolean } = { judge: "real", repeat: 1, minLabels: 10, maxCalls: 20, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--judge") {
      const value = argv[++index];
      if (value !== "real" && value !== "inverted" && value !== "always-pass") throw new Error(`--judge must be real, inverted or always-pass; got ${value}`);
      options.judge = value;
    } else if (arg === "--repeat") options.repeat = Number(argv[++index]);
    else if (arg === "--min-labels") options.minLabels = Number(argv[++index]);
    else if (arg === "--max-calls") options.maxCalls = Number(argv[++index]);
    else if (arg === "--home") options.home = argv[++index];
    else if (arg === "--out") options.out = argv[++index];
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!Number.isInteger(options.repeat) || options.repeat < 1) throw new Error("--repeat must be a positive integer.");
  if (!Number.isInteger(options.minLabels) || options.minLabels < 1) throw new Error("--min-labels must be a positive integer.");
  if (!Number.isInteger(options.maxCalls) || options.maxCalls < 1) throw new Error("--max-calls must be a positive integer.");
  return options;
}

async function main(argv: readonly string[]): Promise<number> {
  const options = parseArgs(argv);
  if (options.help) {
    console.log("Usage: npm run eval:judge -- --judge real|inverted|always-pass [--repeat 3] [--home <dir>] [--min-labels 10] [--max-calls 20] [--out <file>]");
    return 0;
  }
  const dataDirectory = options.home === undefined ? resolveClonePaths().dataDirectory : resolveClonePaths({ dataDirectory: options.home }).dataDirectory;
  const journal = createJournalStore(dataDirectory);
  let report: CalibrationReport;
  try {
    const records = await loadAudits(journal, { gateway: false });
    report = await calibrate(records, { judge: options.judge, repeat: options.repeat, minLabels: options.minLabels, maxCalls: options.maxCalls });
  } finally {
    // `close` is on the concrete store, not the store contract.
    // `close` 在具体存储上，不在存储契约上。
    (journal as { close?: () => void }).close?.();
  }
  console.log(renderReport(report));
  if (options.out !== undefined) {
    await writeFile(options.out, `${JSON.stringify({ ...report, graders: report.graders.map((grader) => ({ ...grader, score: { ...grader.score, agreement: round4(grader.score.agreement), kappa: round4(grader.score.kappa), falsePassUpperBound: round4(grader.score.falsePassUpperBound), recallPass: round4(grader.score.recallPass), recallFail: round4(grader.score.recallFail) } })) }, null, 2)}\n`, "utf8");
    console.log(`Wrote ${options.out}`);
  }
  if (!report.sufficient) return 2;
  return report.graders.some((grader) => grader.trust.verdict === "UNTRUSTED") ? 1 : 0;
}

const invokedDirectly = process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url;
if (invokedDirectly) {
  process.exitCode = await main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  });
}

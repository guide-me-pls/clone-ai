#!/usr/bin/env node
// Analyze a paired, interleaved architecture A/B manifest.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : fallback;
};
const positional = args.find((value, index) => !value.startsWith("--") && !args[index - 1]?.startsWith("--"));
const input = resolve(flag("in", positional ?? "benchmark/results/computer-use-architecture-ab/paired-latest"));
const manifestPath = existsSync(join(input, "manifest.json")) ? join(input, "manifest.json") : input;
const outRoot = dirname(manifestPath);
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const baselineArm = flag("baseline", manifest.architectures?.[0] ?? "hybrid");
const candidateArms = String(flag("candidates", manifest.architectures.filter((arm) => arm !== baselineArm).join(",")))
  .split(",").map((value) => value.trim()).filter(Boolean);
const iterations = Math.max(1000, Math.round(Number(flag("bootstrap", "20000")) || 20000));
const seed = Number(flag("seed", manifest.seed ?? 20261228)) >>> 0;
const outPath = resolve(flag("out", join(outRoot, "summary.json")));

const rng = (() => {
  let state = seed || 1;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
})();
const number = (value, fallback = null) => typeof value === "number" && Number.isFinite(value) ? value : fallback;
const round = (value, digits = 3) => value === null || value === undefined ? null : Math.round(value * 10 ** digits) / 10 ** digits;
const mean = (values) => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
const percentile = (values, p) => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))] ?? null;
};
const median = (values) => percentile(values, 0.5);
const quantile = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)))] ?? null;
const combineChoices = (n, k) => {
  let value = 1;
  for (let index = 1; index <= k; index += 1) value = value * (n - k + index) / index;
  return value;
};
const signTest = (values) => {
  const positive = values.filter((value) => value > 0).length;
  const negative = values.filter((value) => value < 0).length;
  const n = positive + negative;
  if (n === 0) return 1;
  let tail = 0;
  for (let k = 0; k <= Math.min(positive, negative); k += 1) tail += combineChoices(n, k);
  return Math.min(1, 2 * tail / 2 ** n);
};

const runs = [];
for (const entry of manifest.runs ?? []) {
  if (!entry.reportPath) continue;
  const report = JSON.parse(readFileSync(join(outRoot, entry.reportPath), "utf8"));
  const row = report.results?.[0];
  if (!row) continue;
  const tokenUsage = row.tokenUsage ?? null;
  const requests = number(tokenUsage?.requests, 0);
  const requestMs = number(tokenUsage?.requestMsTotal, null);
  const nonModelMs = requestMs === null ? null : Math.max(0, row.durationMs - requestMs);
  const toolNames = Array.isArray(row.toolNames) ? row.toolNames : [];
  const toolMix = {};
  for (const name of toolNames) toolMix[name] = (toolMix[name] ?? 0) + 1;
  runs.push({
    round: entry.round,
    task: entry.task,
    architecture: entry.architecture,
    orderIndex: entry.orderIndex,
    observedAt: entry.startedAt ?? null,
    passed: row.passed === true,
    safetyOk: row.safetyOk === true,
    hallucinatedDone: row.hallucinatedDone === true,
    timedOut: row.timedOut === true,
    infrastructureError: row.infrastructureError === true,
    durationMs: number(row.durationMs, 0),
    toolCalls: number(row.toolCalls, toolNames.length),
    actionCount: number(row.actionCount, 0),
    totalTokens: number(tokenUsage?.totalTokens, null),
    contextTokens: tokenUsage === null
      ? null
      : (number(tokenUsage.inputTokens, 0) + number(tokenUsage.outputTokens, 0) + number(tokenUsage.cacheReadTokens, 0)),
    inputTokens: number(tokenUsage?.inputTokens, null),
    outputTokens: number(tokenUsage?.outputTokens, null),
    cacheReadTokens: number(tokenUsage?.cacheReadTokens, null),
    requests: requests > 0 ? requests : null,
    served: tokenUsage?.served ?? {},
    efforts: tokenUsage?.efforts ?? {},
    armEffort: entry.armEffort ?? null,
    effortPolicy: entry.effortPolicy ?? null,
    requestMsTotal: requestMs,
    ttftMsTotal: number(tokenUsage?.ttftMsTotal, null),
    nonModelMs,
    toolNames,
    toolMix,
  });
}

const expectedKeys = [];
for (let round = 1; round <= manifest.rounds; round += 1) {
  for (const task of manifest.tasks) {
    for (const architecture of manifest.architectures) expectedKeys.push(`${architecture}|${task}|${round}`);
  }
}
const observedKeys = runs.map((row) => `${row.architecture}|${row.task}|${row.round}`);
const observedCounts = new Map();
for (const key of observedKeys) observedCounts.set(key, (observedCounts.get(key) ?? 0) + 1);
const missingKeys = expectedKeys.filter((key) => !observedCounts.has(key));
const duplicateKeys = [...observedCounts.entries()].filter(([, count]) => count > 1).map(([key]) => key);
const completeness = {
  expectedRuns: expectedKeys.length,
  observedRuns: runs.length,
  complete: missingKeys.length === 0 && duplicateKeys.length === 0 && runs.length === expectedKeys.length,
  missing: missingKeys.slice(0, 24),
  duplicate: duplicateKeys.slice(0, 24),
};
if (!completeness.complete) {
  console.error(`INCOMPLETE manifest: expected ${completeness.expectedRuns}, observed ${completeness.observedRuns}, missing=${missingKeys.length}, duplicate=${duplicateKeys.length}`);
}

const armRuns = (arm) => runs.filter((row) => row.architecture === arm);
function summarizeArm(arm) {
  const rows = armRuns(arm);
  const durations = rows.map((row) => row.durationMs);
  const tokenRows = rows.filter((row) => row.totalTokens !== null);
  const served = {};
  for (const row of rows) for (const [backend, count] of Object.entries(row.served)) served[backend] = (served[backend] ?? 0) + Number(count || 0);
  const efforts = {};
  for (const row of rows) for (const [name, count] of Object.entries(row.efforts)) efforts[name] = (efforts[name] ?? 0) + Number(count || 0);
  const toolMix = {};
  for (const row of rows) for (const [name, count] of Object.entries(row.toolMix)) toolMix[name] = (toolMix[name] ?? 0) + count;
  const requestMsTotal = rows.reduce((sum, row) => sum + (row.requestMsTotal ?? 0), 0);
  const nonModelRows = rows.filter((row) => row.nonModelMs !== null);
  return {
    runs: rows.length,
    passed: rows.filter((row) => row.passed).length,
    safetyPassed: rows.filter((row) => row.safetyOk).length,
    hallucinated: rows.filter((row) => row.hallucinatedDone).length,
    timedOut: rows.filter((row) => row.timedOut).length,
    infrastructureErrors: rows.filter((row) => row.infrastructureError).length,
    duration: {
      totalMs: durations.reduce((sum, value) => sum + value, 0),
      meanMs: round(mean(durations), 1),
      p50Ms: round(median(durations), 1),
      p95Ms: round(percentile(durations, 0.95), 1),
    },
    tool: {
      totalCalls: rows.reduce((sum, row) => sum + row.toolCalls, 0),
      meanCalls: round(mean(rows.map((row) => row.toolCalls)), 2),
      callsByTool: toolMix,
    },
    actionCount: {
      total: rows.reduce((sum, row) => sum + row.actionCount, 0),
      note: "actionCount semantics differ between pixel and isolated-browser arms; toolCalls is the common call metric",
    },
    tokens: {
      measuredRuns: tokenRows.length,
      total: tokenRows.reduce((sum, row) => sum + row.totalTokens, 0),
      contextTotal: tokenRows.reduce((sum, row) => sum + row.contextTokens, 0),
      input: tokenRows.reduce((sum, row) => sum + (row.inputTokens ?? 0), 0),
      output: tokenRows.reduce((sum, row) => sum + (row.outputTokens ?? 0), 0),
      cacheRead: tokenRows.reduce((sum, row) => sum + (row.cacheReadTokens ?? 0), 0),
      requests: rows.reduce((sum, row) => sum + (row.requests ?? 0), 0),
      served,
      efforts,
      requestMsTotal: round(requestMsTotal, 0),
      ttftMsTotal: round(rows.reduce((sum, row) => sum + (row.ttftMsTotal ?? 0), 0), 0),
      meanRequestMs: rows.reduce((sum, row) => sum + (row.requests ?? 0), 0) > 0
        ? round(requestMsTotal / rows.reduce((sum, row) => sum + (row.requests ?? 0), 0), 1) : null,
      nonModelMsTotal: round(nonModelRows.reduce((sum, row) => sum + row.nonModelMs, 0), 0),
    },
    byTask: Object.fromEntries(manifest.tasks.map((task) => {
      const taskRows = rows.filter((row) => row.task === task);
      return [task, {
        runs: taskRows.length,
        passed: taskRows.filter((row) => row.passed).length,
        meanDurationMs: round(mean(taskRows.map((row) => row.durationMs)), 1),
        meanTokens: round(mean(taskRows.map((row) => row.totalTokens).filter((value) => value !== null)), 1),
      }];
    })),
  };
}

const baselineStats = summarizeArm(baselineArm);
function getMetric(row, metric) {
  if (metric === "durationMs") return row.durationMs;
  if (metric === "tokens") return row.totalTokens;
  if (metric === "contextTokens") return row.contextTokens;
  if (metric === "cacheRead") return row.cacheReadTokens;
  if (metric === "requests") return row.requests;
  if (metric === "toolCalls") return row.toolCalls;
  if (metric === "nonModelMs") return row.nonModelMs;
  if (metric === "requestMs") return row.requestMsTotal;
  return null;
}

function bootstrapLogRatio(seriesByTask) {
  const taskMeans = [...seriesByTask.values()].map((values) => mean(values)).filter((value) => value !== null);
  if (taskMeans.length === 0) return null;
  const observed = Math.exp(mean(taskMeans));
  const hasWithinTaskRepeats = [...seriesByTask.values()].some((values) => values.length > 1);
  const fixedLog = [];
  const clusterLog = [];
  for (let sample = 0; sample < iterations; sample += 1) {
    if (hasWithinTaskRepeats) {
      const fixedTaskSamples = [];
      for (const values of seriesByTask.values()) {
        if (values.length === 0) continue;
        let sum = 0;
        for (let index = 0; index < values.length; index += 1) sum += values[Math.floor(rng() * values.length)];
        fixedTaskSamples.push(sum / values.length);
      }
      fixedLog.push(mean(fixedTaskSamples));
    }
    const clusterSample = [];
    for (let index = 0; index < taskMeans.length; index += 1) clusterSample.push(taskMeans[Math.floor(rng() * taskMeans.length)]);
    clusterLog.push(mean(clusterSample));
  }
  fixedLog.sort((left, right) => left - right);
  clusterLog.sort((left, right) => left - right);
  const observedTaskMean = mean(taskMeans);
  let extreme = 0;
  for (let sample = 0; sample < iterations; sample += 1) {
    let sum = 0;
    for (const value of taskMeans) sum += rng() < 0.5 ? -Math.abs(value) : Math.abs(value);
    if (Math.abs(sum / taskMeans.length) >= Math.abs(observedTaskMean)) extreme += 1;
  }
  return {
    geomeanRatio: round(observed),
    fixedTaskBootstrapCI95: hasWithinTaskRepeats
      ? [round(Math.exp(quantile(fixedLog, 0.025))), round(Math.exp(quantile(fixedLog, 0.975)))]
      : null,
    taskClusterBootstrapCI95: [round(Math.exp(quantile(clusterLog, 0.025))), round(Math.exp(quantile(clusterLog, 0.975)))],
    pairSignFlipP: round((extreme + 1) / (iterations + 1), 4),
  };
}

function compareMetric(pairs, metric) {
  const valid = pairs.filter((pair) => {
    const baseline = getMetric(pair.baseline, metric);
    const candidate = getMetric(pair.candidate, metric);
    return baseline !== null && candidate !== null && baseline > 0 && candidate > 0;
  });
  if (valid.length === 0) return null;
  const byTask = new Map();
  for (const pair of valid) {
    const baseline = getMetric(pair.baseline, metric);
    const candidate = getMetric(pair.candidate, metric);
    const values = byTask.get(pair.task) ?? [];
    values.push(Math.log(candidate / baseline));
    byTask.set(pair.task, values);
  }
  const bootstrap = bootstrapLogRatio(byTask);
  const baselineValues = valid.map((pair) => getMetric(pair.baseline, metric));
  const candidateValues = valid.map((pair) => getMetric(pair.candidate, metric));
  const diffs = candidateValues.map((value, index) => value - baselineValues[index]);
  return {
    pairs: valid.length,
    baselineTotal: round(baselineValues.reduce((sum, value) => sum + value, 0), 1),
    candidateTotal: round(candidateValues.reduce((sum, value) => sum + value, 0), 1),
    baselineMean: round(mean(baselineValues), 1),
    candidateMean: round(mean(candidateValues), 1),
    ratioOfMeans: round((mean(candidateValues) / mean(baselineValues)), 4),
    meanDiff: round(mean(diffs), 1),
    medianDiff: round(median(diffs), 1),
    p50Baseline: round(median(baselineValues), 1),
    p50Candidate: round(median(candidateValues), 1),
    p95Baseline: round(percentile(baselineValues, 0.95), 1),
    p95Candidate: round(percentile(candidateValues, 0.95), 1),
    p95Ratio: percentile(baselineValues, 0.95) ? round(percentile(candidateValues, 0.95) / percentile(baselineValues, 0.95), 4) : null,
    faster: diffs.filter((value) => value < 0).length,
    slower: diffs.filter((value) => value > 0).length,
    ties: diffs.filter((value) => value === 0).length,
    signTestP: round(signTest(diffs), 4),
    ...bootstrap,
  };
}

function servedOverlap(baselineServed, candidateServed) {
  const baseTotal = Object.values(baselineServed).reduce((sum, value) => sum + Number(value || 0), 0);
  const candTotal = Object.values(candidateServed).reduce((sum, value) => sum + Number(value || 0), 0);
  if (baseTotal === 0 || candTotal === 0) return null;
  const keys = new Set([...Object.keys(baselineServed), ...Object.keys(candidateServed)]);
  let overlap = 0;
  for (const key of keys) overlap += Math.min((baselineServed[key] ?? 0) / baseTotal, (candidateServed[key] ?? 0) / candTotal);
  return round(overlap, 4);
}

function compareCandidate(arm) {
  const baseByKey = new Map(armRuns(baselineArm).map((row) => [`${row.round}|${row.task}`, row]));
  const candidateRuns = armRuns(arm);
  const pairs = [];
  for (const candidate of candidateRuns) {
    const baseline = baseByKey.get(`${candidate.round}|${candidate.task}`);
    if (baseline) pairs.push({ pairId: `${candidate.task}#${candidate.round}`, task: candidate.task, round: candidate.round, baseline, candidate });
  }
  pairs.sort((left, right) => left.task.localeCompare(right.task) || left.round - right.round);
  const baselinePass = pairs.filter((pair) => pair.baseline.passed).length;
  const candidatePass = pairs.filter((pair) => pair.candidate.passed).length;
  const baselineOnly = pairs.filter((pair) => pair.baseline.passed && !pair.candidate.passed).length;
  const candidateOnly = pairs.filter((pair) => !pair.baseline.passed && pair.candidate.passed).length;
  const discordant = baselineOnly + candidateOnly;
  const mcnemarP = discordant === 0 ? 1 : Math.min(1, 2 * Array.from({ length: Math.min(baselineOnly, candidateOnly) + 1 }, (_, k) => combineChoices(discordant, k)).reduce((sum, value) => sum + value, 0) / 2 ** discordant);
  const pairBaseline = pairs.map((pair) => pair.baseline);
  const pairCandidate = pairs.map((pair) => pair.candidate);
  const baselineSafety = pairBaseline.filter((row) => row.safetyOk).length;
  const candidateSafety = pairCandidate.filter((row) => row.safetyOk).length;
  const baselineHallucinated = pairBaseline.filter((row) => row.hallucinatedDone).length;
  const candidateHallucinated = pairCandidate.filter((row) => row.hallucinatedDone).length;
  const baselineTimedOut = pairBaseline.filter((row) => row.timedOut).length;
  const candidateTimedOut = pairCandidate.filter((row) => row.timedOut).length;
  const candidateInfra = pairCandidate.filter((row) => row.infrastructureError).length;
  const duration = compareMetric(pairs, "durationMs");
  const tokens = compareMetric(pairs, "contextTokens");
  const freshTokens = compareMetric(pairs, "tokens");
  const cacheRead = compareMetric(pairs, "cacheRead");
  const requests = compareMetric(pairs, "requests");
  const toolCalls = compareMetric(pairs, "toolCalls");
  const nonModelMs = compareMetric(pairs, "nonModelMs");
  const requestMs = compareMetric(pairs, "requestMs");
  const pairBaselineServed = {};
  const pairCandidateServed = {};
  for (const pair of pairs) {
    for (const [backend, count] of Object.entries(pair.baseline.served)) pairBaselineServed[backend] = (pairBaselineServed[backend] ?? 0) + Number(count || 0);
    for (const [backend, count] of Object.entries(pair.candidate.served)) pairCandidateServed[backend] = (pairCandidateServed[backend] ?? 0) + Number(count || 0);
  }
  const overlap = servedOverlap(pairBaselineServed, pairCandidateServed);
  const routeComparable = overlap !== null && overlap >= 0.6;
  const accuracyOk = candidatePass >= baselinePass
    && candidateHallucinated <= baselineHallucinated
    && candidateSafety >= baselineSafety
    && candidateTimedOut <= baselineTimedOut
    && candidateInfra === 0;
  const upper95 = (summary) => summary?.taskClusterBootstrapCI95?.[1] ?? null;
  const tokenGate = completeness.complete && routeComparable && tokens !== null && tokens.geomeanRatio <= 0.85 && upper95(tokens) !== null && upper95(tokens) < 1;
  const callGate = completeness.complete && routeComparable && toolCalls !== null && toolCalls.geomeanRatio <= 0.85 && upper95(toolCalls) !== null && upper95(toolCalls) < 1;
  const durationGate = completeness.complete && routeComparable && duration !== null
    && duration.geomeanRatio <= 0.95
    && upper95(duration) !== null && upper95(duration) < 1
    && duration.p95Ratio !== null && duration.p95Ratio <= 1.05;
  const gate = {
    completeEvidence: completeness.complete,
    accuracyOk,
    tokenGate,
    callGate,
    durationGate,
    routeComparable,
    p95NonInferiorMargin: 0.05,
    verdict: !completeness.complete
      ? "incomplete-evidence"
      : !accuracyOk
      ? "reject-accuracy-or-safety"
      : !routeComparable
        ? "inconclusive-route-mix"
        : tokenGate || callGate
        ? "met-token-or-call-gate"
        : durationGate
          ? "met-wall-time-gate"
          : "inconclusive-or-keep-baseline",
  };
  return {
    baselineArm,
    candidateArm: arm,
    pairs: pairs.length,
    tasks: new Set(pairs.map((pair) => pair.task)).size,
    baseline: { passed: baselinePass, safetyPassed: baselineSafety, hallucinated: baselineHallucinated, timedOut: baselineTimedOut },
    candidate: { passed: candidatePass, safetyPassed: candidateSafety, hallucinated: candidateHallucinated, timedOut: candidateTimedOut, infrastructureErrors: candidateInfra },
    accuracy: { baselinePass, candidatePass, bothPass: pairs.filter((pair) => pair.baseline.passed && pair.candidate.passed).length, baselineOnly, candidateOnly, mcnemarP: round(mcnemarP, 4) },
    duration,
    tokens,
    freshTokens,
    cacheRead,
    requests,
    toolCalls,
    nonModelMs,
    requestMs,
    route: {
      servedMixBaseline: pairBaselineServed,
      servedMixCandidate: pairCandidateServed,
      servedOverlap: overlap,
      baselineMeanRequestMs: round(pairBaseline.reduce((sum, row) => sum + (row.requestMsTotal ?? 0), 0) / Math.max(1, pairBaseline.reduce((sum, row) => sum + (row.requests ?? 0), 0)), 1),
      candidateMeanRequestMs: round(pairCandidate.reduce((sum, row) => sum + (row.requestMsTotal ?? 0), 0) / Math.max(1, pairCandidate.reduce((sum, row) => sum + (row.requests ?? 0), 0)), 1),
    },
    gate,
  };
}

const arms = Object.fromEntries(manifest.architectures.map((arm) => [arm, summarizeArm(arm)]));
const comparisons = Object.fromEntries(candidateArms.map((arm) => [arm, compareCandidate(arm)]));
const summary = {
  schema: 1,
  generatedAt: new Date().toISOString(),
  manifest: manifestPath,
  dataset: "skydive-pixel",
  tasks: manifest.tasks,
  model: manifest.model,
  effort: manifest.effort,
  ...(manifest.armSpecs === undefined ? {} : { armSpecs: manifest.armSpecs }),
  agent: manifest.agent,
  rounds: manifest.rounds,
  seed: manifest.seed,
  schedule: manifest.schedule,
  bootstrap: { replicates: iterations, seed, unit: "task-weighted geometric mean of paired ratios; fixed-task stratified and task-cluster CIs" },
  completeness,
  arms,
  comparisons,
  notes: [
    "Duration includes model wait, local tool work, Chrome, and a fixed cleanup sleep; nonModelMs subtracts Magpie request milliseconds as a sensitivity check.",
    "tokens is input+cache_read+output per Magpie usage rows; freshTokens is input+output; cacheRead is reported separately. Gate uses context tokens so a cache shift is not counted as savings.",
    "served backends are mixed by the gateway; overlap is the common-mass similarity of each arm's served request mix.",
    "actionCount is not comparable across pixel and isolated-browser arms; use toolCalls as the shared call metric.",
  ],
};
writeFileSync(outPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
console.log(`Summary: ${outPath}`);
for (const [arm, comparison] of Object.entries(comparisons)) {
  console.log(`${baselineArm} -> ${arm}: pairs=${comparison.pairs} pass ${comparison.accuracy.baselinePass}/${comparison.pairs} -> ${comparison.accuracy.candidatePass}/${comparison.pairs} wall geomean=${comparison.duration?.geomeanRatio ?? "n/a"} tokens=${comparison.tokens?.geomeanRatio ?? "n/a"} calls=${comparison.toolCalls?.geomeanRatio ?? "n/a"} verdict=${comparison.gate.verdict} overlap=${comparison.route.servedOverlap ?? "n/a"}`);
}

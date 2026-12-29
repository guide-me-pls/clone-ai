#!/usr/bin/env node
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const dir = resolve(process.argv[2] ?? "benchmark/results/computer-use-timeline-ab");
const files = readdirSync(dir)
  .filter((name) => name.startsWith("computer-use-clone-ai-") && name.endsWith(".json"))
  .sort();
const reports = files.map((name) => ({ name, ...JSON.parse(readFileSync(join(dir, name), "utf8")) }));
const offReports = reports.filter((report) => report.timeline === "off");
const onReports = reports.filter((report) => report.timeline === "on");
if (offReports.length === 0 || onReports.length === 0) {
  throw new Error("Need both timeline=off and timeline=on reports");
}

const offByTask = new Map(offReports.flatMap((report) => report.results.map((row) => [row.task, { ...row, split: report.split }])));
const paired = onReports.flatMap((report) => report.results.map((row) => {
  const baseline = offByTask.get(row.task);
  if (baseline === undefined) return undefined;
  return {
    task: row.task,
    split: report.split,
    offMs: baseline.durationMs,
    onMs: row.durationMs,
    diffMs: row.durationMs - baseline.durationMs,
    offCalls: baseline.toolCalls,
    onCalls: row.toolCalls,
    offActions: baseline.actionCount,
    onActions: row.actionCount,
    offPass: baseline.passed,
    onPass: row.passed,
    offToolErrors: baseline.toolErrors,
    onToolErrors: row.toolErrors,
  };
})).filter((row) => row !== undefined);

function summarize(rows) {
  const totalOffMs = rows.reduce((sum, row) => sum + row.offMs, 0);
  const totalOnMs = rows.reduce((sum, row) => sum + row.onMs, 0);
  const diffs = rows.map((row) => row.diffMs);
  const sortedDiffs = [...diffs].sort((left, right) => left - right);
  const sortedOff = rows.map((row) => row.offMs).sort((left, right) => left - right);
  const sortedOn = rows.map((row) => row.onMs).sort((left, right) => left - right);
  const percentile = (values, ratio) => values[Math.min(values.length - 1, Math.floor(values.length * ratio))] ?? 0;
  let seed = 20261228;
  const random = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const bootstrapMeans = [];
  for (let sample = 0; sample < 50_000; sample += 1) {
    let sum = 0;
    for (let index = 0; index < rows.length; index += 1) sum += diffs[Math.floor(random() * rows.length)];
    bootstrapMeans.push(sum / rows.length);
  }
  bootstrapMeans.sort((left, right) => left - right);
  const faster = rows.filter((row) => row.diffMs < 0).length;
  const slower = rows.filter((row) => row.diffMs > 0).length;
  const signN = faster + slower;
  let tailMass = 0;
  const choose = (n, k) => {
    let value = 1;
    for (let index = 1; index <= k; index += 1) value = value * (n - k + index) / index;
    return value;
  };
  for (let k = 0; k <= Math.min(faster, slower); k += 1) tailMass += choose(signN, k);
  const signTestP = signN === 0 ? 1 : Math.min(1, 2 * tailMass / 2 ** signN);
  return {
    n: rows.length,
    passOff: rows.filter((row) => row.offPass).length,
    passOn: rows.filter((row) => row.onPass).length,
    totalOffMs,
    totalOnMs,
    totalPercent: Math.round((totalOnMs / totalOffMs - 1) * 1000) / 10,
    meanOffMs: Math.round(totalOffMs / rows.length),
    meanOnMs: Math.round(totalOnMs / rows.length),
    meanDiffMs: Math.round(diffs.reduce((sum, value) => sum + value, 0) / rows.length),
    medianDiffMs: sortedDiffs[Math.floor(sortedDiffs.length / 2)],
    p50OffMs: percentile(sortedOff, 0.5),
    p50OnMs: percentile(sortedOn, 0.5),
    p95OffMs: percentile(sortedOff, 0.95),
    p95OnMs: percentile(sortedOn, 0.95),
    bootstrapMeanDiffCI95: [Math.round(bootstrapMeans[Math.floor(bootstrapMeans.length * 0.025)]), Math.round(bootstrapMeans[Math.floor(bootstrapMeans.length * 0.975)])],
    faster,
    slower,
    ties: rows.length - faster - slower,
    signTestP: Math.round(signTestP * 1000) / 1000,
    offCalls: rows.reduce((sum, row) => sum + row.offCalls, 0),
    onCalls: rows.reduce((sum, row) => sum + row.onCalls, 0),
    offActions: rows.reduce((sum, row) => sum + row.offActions, 0),
    onActions: rows.reduce((sum, row) => sum + row.onActions, 0),
    offToolErrors: rows.reduce((sum, row) => sum + row.offToolErrors, 0),
    onToolErrors: rows.reduce((sum, row) => sum + row.onToolErrors, 0),
  };
}

const summary = {
  generatedAt: new Date().toISOString(),
  directory: dir,
  model: [...new Set(reports.map((report) => report.model))],
  effort: [...new Set(reports.map((report) => report.effort))],
  repeat: [...new Set(reports.map((report) => report.repeat))],
  reports: reports.map((report) => ({ file: report.name, split: report.split, timeline: report.timeline, passAt1Count: report.passAt1Count, p50DurationMs: report.p50DurationMs, averageActions: report.averageActions, upstreamMix: report.upstreamMix })),
  all: summarize(paired),
  splits: Object.fromEntries(["dev", "hard", "extreme"].map((split) => [split, summarize(paired.filter((row) => row.split === split))])),
  paired,
};
const path = join(dir, "summary.json");
writeFileSync(path, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
console.log(JSON.stringify({ path, all: summary.all, splits: summary.splits }, null, 2));

#!/usr/bin/env node
/**
 * Eval for the model cleanup pass of voice transcripts.
 *
 * Runs `refineVoiceTranscript` (src/desktop/voice-refine.ts) on the curated
 * raw→clean manifest benchmark/voice/refine-manifest.json and scores each
 * case: required phrases present, forbidden fillers/homophones absent. The raw
 * transcript is scored with the same rules as the baseline, so the summary
 * shows how many cases the model fixed and whether it broke any clean case.
 *
 * Usage:
 *   node --experimental-strip-types benchmark/voice/refine-eval.mjs \
 *     --out benchmark/results/voice-refine.json
 *   node --experimental-strip-types benchmark/voice/refine-eval.mjs --only zh-homophone-fix --limit 5
 *
 * Provider: the configured Main Agent endpoint (CLONE_AI_NATIVE_BASE_URL /
 * CLONE_AI_NATIVE_MODEL, or ~/.clone/config.json); `--model` and `--base-url`
 * override for one run. No audio is synthesized or uploaded.
 *
 * 语音终稿模型校对的评测。
 *
 * 在人工整理的 raw→clean 清单 benchmark/voice/refine-manifest.json 上运行
 * `refineVoiceTranscript`（src/desktop/voice-refine.ts）并逐题评分：必须包含的短语存在、
 * 禁止的口癖/同音字不存在。原始转写用同一套规则作为基线评分，因此汇总能看出模型修好了多少题、
 * 是否破坏了原本干净的例子。
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { resolveClonePaths } from "../../src/config/clone-home.ts";
import { refineVoiceTranscript } from "../../src/desktop/voice-refine.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../..");

const HELP = `Usage: node --experimental-strip-types benchmark/voice/refine-eval.mjs [options]

Options:
  --out <json>          result path (default: benchmark/results/voice-refine.json)
  --manifest <json>     manifest path (default: benchmark/voice/refine-manifest.json)
  --data-dir <dir>      clone home for persisted endpoint config (default: ~/.clone)
  --model <id>          override CLONE_AI_NATIVE_MODEL for this run
  --base-url <url>      override CLONE_AI_NATIVE_BASE_URL for this run
  --timeout-ms <ms>     per-case timeout (default: 6000)
  --limit <N>           run only the first N selected cases
  --only <id[,id...]>   run only the listed case ids
  --json                print the result JSON to stdout
  --help                show this help
`;

function parseArgs(argv) {
  const args = {
    out: join(repoRoot, "benchmark", "results", "voice-refine.json"),
    manifest: join(here, "refine-manifest.json"),
    dataDirectory: resolveClonePaths().dataDirectory,
    model: undefined,
    baseUrl: undefined,
    timeoutMs: 6000,
    limit: null,
    only: [],
    json: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const next = () => {
      index += 1;
      if (index >= argv.length) throw new Error(`${flag} needs a value`);
      return argv[index];
    };
    if (flag === "--out") args.out = resolve(next());
    else if (flag === "--manifest") args.manifest = resolve(next());
    else if (flag === "--data-dir") args.dataDirectory = resolve(next());
    else if (flag === "--model") args.model = next();
    else if (flag === "--base-url") args.baseUrl = next();
    else if (flag === "--timeout-ms") args.timeoutMs = Number(next());
    else if (flag === "--limit") args.limit = Number(next());
    else if (flag === "--only") args.only = next().split(",").map((id) => id.trim()).filter(Boolean);
    else if (flag === "--json") args.json = true;
    else if (flag === "--help" || flag === "-h") args.help = true;
    else throw new Error(`unknown flag: ${flag}`);
  }
  return args;
}

function checkCase(text, caseDef) {
  const missing = (caseDef.mustContain ?? []).filter((needle) => !text.includes(needle));
  const forbidden = (caseDef.mustNotContain ?? []).filter((needle) => text.includes(needle));
  return { pass: missing.length === 0 && forbidden.length === 0, missing, forbidden };
}

function percentile(values, fraction) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * fraction) - 1));
  return sorted[index];
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (!Number.isFinite(args.timeoutMs) || args.timeoutMs <= 0) throw new Error("--timeout-ms must be positive");
  const manifest = JSON.parse(await readFile(args.manifest, "utf8"));
  let selected = manifest.cases;
  if (args.only.length > 0) {
    const known = new Set(manifest.cases.map((item) => item.id));
    const unknown = args.only.filter((id) => !known.has(id));
    if (unknown.length > 0) throw new Error(`Unknown case id(s): ${unknown.join(", ")}`);
    const wanted = new Set(args.only);
    selected = selected.filter((item) => wanted.has(item.id));
  }
  if (args.limit !== null) {
    if (!Number.isFinite(args.limit) || args.limit < 1) throw new Error("--limit must be a positive integer");
    selected = selected.slice(0, Math.trunc(args.limit));
  }
  if (selected.length === 0) throw new Error("No cases selected");

  const environment = { ...process.env };
  if (args.model !== undefined) environment.CLONE_AI_NATIVE_MODEL = args.model;
  if (args.baseUrl !== undefined) environment.CLONE_AI_NATIVE_BASE_URL = args.baseUrl;

  const results = [];
  for (const caseDef of selected) {
    const baseline = checkCase(caseDef.raw, caseDef);
    const refined = await refineVoiceTranscript(
      { text: caseDef.raw, locale: caseDef.locale ?? "zh-CN" },
      { dataDirectory: args.dataDirectory, log: false, timeoutMs: args.timeoutMs, environment },
    );
    const scored = checkCase(refined.text, caseDef);
    results.push({
      id: caseDef.id,
      locale: caseDef.locale ?? "zh-CN",
      bucket: caseDef.bucket,
      difficulty: caseDef.difficulty,
      raw: caseDef.raw,
      expected: caseDef.expected,
      actual: refined.text,
      baselinePass: baseline.pass,
      baselineMissing: baseline.missing,
      baselineForbidden: baseline.forbidden,
      pass: scored.pass,
      missing: scored.missing,
      forbidden: scored.forbidden,
      exact: refined.text === caseDef.expected,
      refined: refined.refined,
      model: refined.model,
      elapsedMs: refined.elapsedMs,
      fallbackReason: refined.fallbackReason,
      tokens: refined.usage?.totalTokens,
    });
  }

  const fixed = results.filter((item) => !item.baselinePass && item.pass).length;
  const broken = results.filter((item) => item.baselinePass && !item.pass).length;
  const latencies = results.map((item) => item.elapsedMs);
  const tokens = results.map((item) => item.tokens).filter((value) => typeof value === "number");
  const summary = {
    cases: results.length,
    baselinePass: results.filter((item) => item.baselinePass).length,
    refinedPass: results.filter((item) => item.pass).length,
    fixed,
    broken,
    exact: results.filter((item) => item.exact).length,
    refinedCount: results.filter((item) => item.refined).length,
    fallbackCount: results.filter((item) => item.fallbackReason !== undefined).length,
    latencyP50Ms: percentile(latencies, 0.5),
    latencyP95Ms: percentile(latencies, 0.95),
    tokensTotal: tokens.reduce((sum, value) => sum + value, 0),
    tokensAverage: tokens.length === 0 ? null : Math.round(tokens.reduce((sum, value) => sum + value, 0) / tokens.length),
  };
  const payload = {
    kind: "voice-refine-eval",
    date: new Date().toISOString(),
    command: `node --experimental-strip-types benchmark/voice/refine-eval.mjs ${process.argv.slice(2).join(" ")}`.trim(),
    provider: environment.CLONE_AI_NATIVE_BASE_URL ?? "persisted-config",
    model: environment.CLONE_AI_NATIVE_MODEL ?? results.find((item) => item.model)?.model ?? "persisted-config",
    machine: `${os.platform()} ${os.release()} ${os.arch()} · ${os.cpus().length} cores · ${Math.round(os.totalmem() / 1024 ** 3)} GB RAM · Node ${process.version}`,
    manifest: { name: manifest.name, version: manifest.version, split: manifest.split, cases: manifest.cases.length },
    summary,
    cases: results,
  };
  await mkdir(dirname(args.out), { recursive: true });
  await writeFile(args.out, `${JSON.stringify(payload, null, 2)}\n`, "utf8");

  if (!args.json) {
    for (const item of results) {
      const mark = item.pass ? "PASS" : "FAIL";
      const base = item.baselinePass ? "baseline=PASS" : "baseline=FAIL";
      console.log(`${item.id.padEnd(28)} ${mark} ${base} ${item.elapsedMs}ms  ${item.actual}`);
    }
    console.log("");
    console.log(`Refined pass: ${summary.refinedPass}/${summary.cases} (baseline ${summary.baselinePass}/${summary.cases}) · fixed ${summary.fixed} · broken ${summary.broken} · exact ${summary.exact}/${summary.cases}`);
    console.log(`Latency: p50 ${summary.latencyP50Ms}ms p95 ${summary.latencyP95Ms}ms · tokens total ${summary.tokensTotal} avg ${summary.tokensAverage ?? "n/a"} · fallbacks ${summary.fallbackCount}`);
    console.log(`Result: ${args.out}`);
  } else {
    console.log(JSON.stringify(payload, null, 2));
  }
  return 0;
}

main().then((code) => process.exit(code)).catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});

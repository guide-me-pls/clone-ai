#!/usr/bin/env node
/**
 * Turn failed voice-refinement cases into FailedTrace files for the repair lane.
 *
 * Reads a result JSON from benchmark/voice/refine-eval.mjs and, for every case
 * with `pass: false`, writes one FailedTrace JSON into the clone home's
 * `failed-traces/` folder. `failure.reason` names src/desktop/voice-refine.ts
 * and test/voice-refine.test.ts so `npm run repair` (src/repair/repair-lane.ts)
 * can locate the prompt/guard code and add a regression test.
 *
 * Usage:
 *   node --experimental-strip-types benchmark/voice/export-trace.mjs \
 *     --result benchmark/results/voice-refine.json
 *   node --experimental-strip-types benchmark/voice/export-trace.mjs --result ... --out-dir /tmp/traces --dry-run
 *
 * 把失败的语音校对用例导出为修复通道可消费的 FailedTrace 文件。
 *
 * 读取 benchmark/voice/refine-eval.mjs 的结果 JSON，对每个 `pass: false` 的用例在 clone home
 * 的 `failed-traces/` 目录写入一条 FailedTrace。`failure.reason` 点名
 * src/desktop/voice-refine.ts 与 test/voice-refine.test.ts，使 `npm run repair`
 *（src/repair/repair-lane.ts）能找到提示词/护栏代码并补回归测试。
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { resolveClonePaths } from "../../src/config/clone-home.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../..");

const HELP = `Usage: node --experimental-strip-types benchmark/voice/export-trace.mjs [options]

Options:
  --result <json>     refine-eval result (default: benchmark/results/voice-refine.json)
  --out-dir <dir>     failed-traces directory (default: <clone home>/failed-traces)
  --limit <N>         export at most N failed cases
  --dry-run           print what would be written without writing files
  --help              show this help
`;

function parseArgs(argv) {
  const args = {
    result: join(repoRoot, "benchmark", "results", "voice-refine.json"),
    outDir: join(resolveClonePaths().dataDirectory, "failed-traces"),
    limit: null,
    dryRun: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const next = () => {
      index += 1;
      if (index >= argv.length) throw new Error(`${flag} needs a value`);
      return argv[index];
    };
    if (flag === "--result") args.result = resolve(next());
    else if (flag === "--out-dir") args.outDir = resolve(next());
    else if (flag === "--limit") args.limit = Number(next());
    else if (flag === "--dry-run") args.dryRun = true;
    else if (flag === "--help" || flag === "-h") args.help = true;
    else throw new Error(`unknown flag: ${flag}`);
  }
  return args;
}

function traceForCase(item, model) {
  const digest = createHash("sha256").update(String(item.raw)).digest("hex").slice(0, 8);
  const id = `voice-refine-${item.id}-${digest}`;
  const reasons = [];
  if (item.missing?.length) reasons.push(`missing required phrase(s): ${item.missing.join(" / ")}`);
  if (item.forbidden?.length) reasons.push(`forbidden phrase(s) still present: ${item.forbidden.join(" / ")}`);
  const reason = [
    `Voice refinement failed case ${item.id}: ${reasons.join("; ") || "output rejected"}.`,
    `raw: ${item.raw}`,
    `expected: ${item.expected}`,
    `actual: ${item.actual}`,
    "Fix src/desktop/voice-refine.ts (prompt or cleanRefinedText guards) and add a regression test in test/voice-refine.test.ts.",
  ].join(" ");
  return {
    schemaVersion: 1,
    id,
    runId: id,
    capturedAt: new Date().toISOString(),
    kind: "explicit",
    signals: ["voice-refine-eval"],
    title: `修复语音校对失败用例 ${item.id}`,
    objective: `让 refineVoiceTranscript 在 benchmark/voice/refine-manifest.json 的 ${item.id} 上通过：${reasons.join("; ")}。只改 src/desktop/voice-refine.ts 与 test/voice-refine.test.ts，不改变其他用例。`,
    request: item.raw,
    plan: [],
    failure: { stage: "eval", category: "voice-refine", reason },
    executions: [],
    evidence: [
      { kind: "observation", summary: `expected: ${item.expected}` },
      { kind: "observation", summary: `actual: ${item.actual}` },
      { kind: "observation", summary: `model: ${item.model ?? model ?? "unknown"}` },
    ],
    tail: [
      `refine-eval case ${item.id}: pass=${item.pass} baselinePass=${item.baselinePass}`,
      `missing=${JSON.stringify(item.missing ?? [])} forbidden=${JSON.stringify(item.forbidden ?? [])}`,
    ],
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(HELP);
    return 0;
  }
  const result = JSON.parse(await readFile(args.result, "utf8"));
  const failed = (result.cases ?? []).filter((item) => item.pass === false);
  const selected = args.limit !== null && Number.isFinite(args.limit) && args.limit > 0
    ? failed.slice(0, Math.trunc(args.limit))
    : failed;
  if (selected.length === 0) {
    console.log(`No failed voice-refinement cases in ${args.result}.`);
    return 0;
  }
  if (!args.dryRun) await mkdir(args.outDir, { recursive: true });
  for (const item of selected) {
    const trace = traceForCase(item, result.model);
    const path = join(args.outDir, `${trace.runId}.json`);
    if (args.dryRun) {
      console.log(`would write ${path}`);
      continue;
    }
    await writeFile(path, `${JSON.stringify(trace, null, 2)}\n`, "utf8");
    console.log(`wrote ${path}`);
  }
  console.log(`${selected.length} voice-refinement trace(s) ${args.dryRun ? "previewed" : `written to ${args.outDir}`}; run \`npm run repair -- --max-traces ${selected.length}\` to consume them.`);
  return 0;
}

main().then((code) => process.exit(code)).catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});

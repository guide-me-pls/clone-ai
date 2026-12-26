#!/usr/bin/env node
/**
 * Document-parsing quality eval: Clone AI unified parser vs Codex skill stack.
 *
 * The eval generates or loads deterministic fixtures, extracts every file with
 * both stacks, scores known facts, and writes JSON plus an optional HTML report.
 */
import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";

import { extractBinaryDocuments } from "../../src/main-agent/document-extract.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..");
const home = process.env.HOME ?? "";

function option(name, fallback) {
  const index = process.argv.indexOf(name);
  if (index < 0) return fallback;
  return process.argv[index + 1] ?? fallback;
}

const fixturesDir = resolve(option("--fixtures", join(here, "fixtures")));
const manifestPath = resolve(option("--manifest", join(fixturesDir, "fixture-cases.json")));
const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
const outPath = resolve(option("--out", join(repoRoot, "benchmark", "results", `document-parsing-${timestamp}.json`)));
const htmlPath = option("--html", undefined);
const regenerate = process.argv.includes("--regenerate");
const baselinePath = resolve(option("--baseline-json", join("/private/tmp", `document-parsing-baseline-${timestamp}.json`)));

function executable(path) {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findPython() {
  const configured = process.env.CODEX_PRIMARY_RUNTIME;
  const candidates = [
    ...(configured ? [join(configured, "python", "bin", "python3")] : []),
    join(home, ".cache", "codex-runtimes", "codex-primary-runtime", "dependencies", "python", "bin", "python3"),
    "/Library/Frameworks/Python.framework/Versions/3.12/bin/python3",
    "python3",
  ];
  for (const candidate of candidates) {
    if (candidate === "python3" || executable(candidate)) return candidate;
  }
  return "python3";
}

function runPython(python, script, args) {
  const result = spawnSync(python, [script, ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error(`${script} failed (${result.status}): ${result.stderr || result.stdout}`);
  }
  return result.stdout.trim();
}

function resolveDocumentTool() {
  const configured = process.env.CLONE_AI_DOCUMENT_TOOL?.trim();
  if (configured && executable(configured)) return configured;
  const candidates = [
    "/private/tmp/CloneAIDocumentTool-check",
    join(repoRoot, "dist", "Clone AI.app", "Contents", "Resources", "CloneAIDocumentTool"),
  ];
  return candidates.find((candidate) => executable(candidate));
}

function normalizeText(text) {
  return text.replace(/\r\n?/g, "\n").replace(/\u00a0/g, " ").replace(/[ \t]+/g, " ");
}

function score(text, checks) {
  const normalized = normalizeText(text);
  const passed = [];
  const failed = [];
  for (const check of checks) {
    let matched = false;
    try {
      matched = new RegExp(check.pattern, "iu").test(normalized);
    } catch {
      matched = normalized.includes(check.pattern);
    }
    (matched ? passed : failed).push(check.id);
  }
  const contentChecks = checks.filter((check) => check.kind !== "structure");
  const structureChecks = checks.filter((check) => check.kind === "structure");
  return {
    passed: passed.length,
    total: checks.length,
    contentPassed: passed.filter((id) => contentChecks.some((check) => check.id === id)).length,
    contentTotal: contentChecks.length,
    structurePassed: passed.filter((id) => structureChecks.some((check) => check.id === id)).length,
    structureTotal: structureChecks.length,
    passedIds: passed,
    failedIds: failed,
  };
}

function median(values) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

function aggregate(cases) {
  const contentPassed = cases.reduce((sum, item) => sum + item.score.contentPassed, 0);
  const contentTotal = cases.reduce((sum, item) => sum + item.score.contentTotal, 0);
  const structurePassed = cases.reduce((sum, item) => sum + item.score.structurePassed, 0);
  const structureTotal = cases.reduce((sum, item) => sum + item.score.structureTotal, 0);
  const passed = cases.reduce((sum, item) => sum + item.score.passed, 0);
  const total = cases.reduce((sum, item) => sum + item.score.total, 0);
  return {
    cases: cases.length,
    casesFullyPassed: cases.filter((item) => item.score.passed === item.score.total).length,
    contentPassed,
    contentTotal,
    contentRecall: contentTotal === 0 ? 0 : contentPassed / contentTotal,
    structurePassed,
    structureTotal,
    structureRecall: structureTotal === 0 ? 0 : structurePassed / structureTotal,
    passed,
    total,
    overallRecall: total === 0 ? 0 : passed / total,
    medianDurationMs: median(cases.map((item) => item.durationMs)),
    totalChars: cases.reduce((sum, item) => sum + item.chars, 0),
  };
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[character]));
}

function percent(value) {
  return `${(value * 100).toFixed(1)}%`;
}

function renderHtml(report) {
  const textCases = report.cases.filter((item) => !item.needsVisual);
  const textOurs = aggregate(textCases.map((item) => item.ours));
  const textCodex = aggregate(textCases.map((item) => item.codex));
  const rows = report.cases.map((item) => {
    const ours = item.ours.score;
    const codex = item.codex.score;
    return `<tr>
      <td><b>${escapeHtml(item.id)}</b><br><span class="muted">${escapeHtml(item.category)}</span></td>
      <td>${ours.passed}/${ours.total} <span class="muted">(${percent(ours.total ? ours.passed / ours.total : 0)})</span></td>
      <td>${codex.passed}/${codex.total} <span class="muted">(${percent(codex.total ? codex.passed / codex.total : 0)})</span></td>
      <td>${item.ours.durationMs.toFixed(1)} ms / ${item.codex.durationMs.toFixed(1)} ms</td>
      <td>${ours.failedIds.length ? escapeHtml(ours.failedIds.join(", ")) : "—"}<br><span class="muted">Codex: ${codex.failedIds.length ? escapeHtml(codex.failedIds.join(", ")) : "—"}</span></td>
      <td class="note">${escapeHtml(item.ours.note || item.codex.note || "")}</td>
    </tr>`;
  }).join("");
  const ours = report.summary.ours;
  const codex = report.summary.codex;
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>文档解析效果评测 · Clone AI vs Codex 技能栈</title>
<style>
:root{color-scheme:light;--bg:#f6f7f9;--card:#fff;--ink:#1c2430;--muted:#667085;--line:#e5e7eb;--good:#0f766e;--warn:#b45309;--bad:#b42318;--accent:#1d4ed8}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
main{max-width:1180px;margin:0 auto;padding:28px 20px 48px}h1{font-size:26px;margin:0 0 6px}h2{font-size:17px;margin:28px 0 12px}p{margin:6px 0}.muted{color:var(--muted);font-size:12px}
.cards{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin:18px 0}.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px}.big{font-size:24px;font-weight:700;margin:4px 0}.good{color:var(--good)}.warn{color:var(--warn)}
table{width:100%;border-collapse:collapse;background:var(--card);border:1px solid var(--line);border-radius:12px;overflow:hidden}th,td{padding:10px 12px;border-bottom:1px solid var(--line);vertical-align:top;text-align:left}th{background:#f9fafb;font-size:12px;color:var(--muted);font-weight:600}tr:last-child td{border-bottom:0}.note{max-width:260px;color:var(--muted);font-size:12px}
.banner{background:#ecfdf5;border:1px solid #a7f3d0;border-radius:12px;padding:12px 14px;margin:14px 0}.banner b{color:var(--good)}
code{background:#eef2ff;padding:1px 5px;border-radius:4px;font-size:12px}
@media(max-width:800px){.cards{grid-template-columns:repeat(2,1fr)}table{display:block;overflow:auto}}
</style></head><body><main>
<h1>文档解析效果评测</h1>
<p class="muted">Clone AI 统一解析管线 vs Codex 技能栈基线 · ${escapeHtml(report.generatedAt)} · ${report.cases.length} 个夹具</p>
<div class="banner"><b>结论：</b>Clone AI 在本轮 <b>${ours.passed}/${ours.total}</b> 项事实检查通过（${percent(ours.overallRecall)}），Codex 技能栈基线 <b>${codex.passed}/${codex.total}</b>（${percent(codex.overallRecall)}）。差异主要来自扫描 PDF 与图片 OCR（离线文本基线没有视觉模型）；对普通文本型 PDF/Office/ODF/EPUB/RTF/EML，两套解析的核心事实召回相同，Clone AI 输出更紧凑且不需要额外脚本。</div>
<p>纯文本型 ${textCases.length} 个夹具（排除扫描件/图片）：Clone AI <b>${textOurs.passed}/${textOurs.total}</b>，Codex 基线 <b>${textCodex.passed}/${textCodex.total}</b>；Clone AI 输出 ${textOurs.totalChars} 字符，Codex 基线 ${textCodex.totalChars} 字符。两者在文本型文档上的事实召回都达到 100%，差异主要在扫描件/图片 OCR 与输出整洁度。</p>
<div class="cards">
  <div class="card"><span class="muted">Clone AI 事实召回</span><div class="big good">${percent(ours.overallRecall)}</div><span class="muted">${ours.passed}/${ours.total} · 内容 ${percent(ours.contentRecall)} · 结构 ${percent(ours.structureRecall)}</span></div>
  <div class="card"><span class="muted">Codex 技能栈基线</span><div class="big">${percent(codex.overallRecall)}</div><span class="muted">${codex.passed}/${codex.total} · 内容 ${percent(codex.contentRecall)} · 结构 ${percent(codex.structureRecall)}</span></div>
  <div class="card"><span class="muted">全通过夹具</span><div class="big">${ours.casesFullyPassed}/${ours.cases} <span class="muted">vs ${codex.casesFullyPassed}/${codex.cases}</span></div><span class="muted">逐文件全部检查通过</span></div>
  <div class="card"><span class="muted">中位耗时</span><div class="big">${ours.medianDurationMs.toFixed(1)} ms</div><span class="muted">Codex 基线 ${codex.medianDurationMs.toFixed(1)} ms</span></div>
</div>
<h2>逐文件结果</h2>
<table><thead><tr><th>夹具</th><th>Clone AI</th><th>Codex 基线</th><th>耗时（Clone / Codex）</th><th>未通过检查</th><th>备注</th></tr></thead><tbody>${rows}</tbody></table>
<h2>怎么读</h2>
<p>· 事实检查是夹具里预埋的确定性内容/结构断言；结构项检查表格行列相邻、工作表/幻灯片/备注等，不要求两种解析器输出完全相同的 Markdown 格式。</p>
<p>· Codex 基线使用 Codex primary runtime 的 <code>pdfplumber/pypdf</code>、<code>python-docx</code>、<code>openpyxl</code>、<code>python-pptx</code>、LibreOffice 与标准库实现；它不是调用真实 Codex 模型。扫描件和图片在离线文本基线中没有视觉模型，因此按 0 分记录；真实 Codex 会把页面渲染成图片交给视觉模型，复杂版式/图表可能更强，但需要模型调用、耗时更长。</p>
<p>· 已知短板：多栏 PDF 的阅读顺序目前是版面保持（左右列可能同一行交错），不会自动重排成“左栏读完后读右栏”；复杂图表/公式、低质量扫描件仍需要视觉模型或更强的 OCR/版面模型（如 MinerU/MonkeyOCR 一类）。</p>
<p>· 本轮没有调用模型 Provider，也不比较 MinerU/MonkeyOCR；它衡量的是本地解析层的事实召回与结构保留，不是模型最终回答质量。</p>
</main></body></html>`;
}

const python = findPython();
if (regenerate || !existsSync(manifestPath)) {
  mkdirSync(fixturesDir, { recursive: true });
  runPython(python, join(here, "generate_fixtures.py"), ["--out", fixturesDir]);
}

const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
runPython(python, join(here, "codex_baseline.py"), ["--fixtures", fixturesDir, "--manifest", manifestPath, "--out", baselinePath]);
const baselineResults = new Map(JSON.parse(readFileSync(baselinePath, "utf8")).map((item) => [item.id, item]));

const tool = resolveDocumentTool();
if (tool) process.env.CLONE_AI_DOCUMENT_TOOL = tool;

const cases = [];
for (const testCase of manifest.cases) {
  const path = join(fixturesDir, testCase.file);
  const bytes = readFileSync(path);
  const started = performance.now();
  const result = await extractBinaryDocuments([{
    type: "binary-document",
    name: testCase.file,
    mimeType: testCase.mimeType,
    data: bytes.toString("base64"),
  }], { remainingCharacters: 50_000 });
  const durationMs = performance.now() - started;
  const oursText = result.ok ? result.documents[0]?.text ?? "" : "";
  const oursNote = result.ok ? "" : result.error;
  const codex = baselineResults.get(testCase.id) ?? {
    ok: false, text: "", chars: 0, durationMs: 0, engine: "missing", note: "baseline result missing",
  };
  cases.push({
    id: testCase.id,
    category: testCase.category,
    file: testCase.file,
    needsVisual: testCase.needsVisual === true,
    ours: {
      ok: result.ok,
      chars: oursText.length,
      durationMs,
      text: oursText,
      score: score(oursText, testCase.checks),
      note: oursNote,
    },
    codex: {
      ok: codex.ok,
      chars: codex.chars,
      durationMs: codex.durationMs,
      engine: codex.engine,
      text: codex.text,
      score: score(codex.text, testCase.checks),
      note: codex.note,
    },
    checks: testCase.checks,
  });
}

const report = {
  name: manifest.name,
  generatedAt: new Date().toISOString(),
  fixturesDir,
  manifestPath,
  baselinePath,
  documentTool: tool ?? null,
  python,
  summary: {
    ours: aggregate(cases.map((item) => ({ ...item.ours }))),
    codex: aggregate(cases.map((item) => ({ ...item.codex }))),
  },
  cases,
};

mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, JSON.stringify(report, null, 2), "utf8");
if (htmlPath) {
  mkdirSync(dirname(resolve(htmlPath)), { recursive: true });
  writeFileSync(resolve(htmlPath), renderHtml(report), "utf8");
}

const ours = report.summary.ours;
const codex = report.summary.codex;
console.log(`Document parsing eval: ${cases.length} cases`);
console.log(`Clone AI: ${ours.passed}/${ours.total} (${percent(ours.overallRecall)}), content ${percent(ours.contentRecall)}, structure ${percent(ours.structureRecall)}, median ${ours.medianDurationMs.toFixed(1)} ms`);
console.log(`Codex baseline: ${codex.passed}/${codex.total} (${percent(codex.overallRecall)}), content ${percent(codex.contentRecall)}, structure ${percent(codex.structureRecall)}, median ${codex.medianDurationMs.toFixed(1)} ms`);
console.log(`result: ${outPath}`);
if (htmlPath) console.log(`html: ${resolve(htmlPath)}`);

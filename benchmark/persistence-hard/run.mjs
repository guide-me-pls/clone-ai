#!/usr/bin/env node
// Run multi-session persistence-hard scenarios and grade with calibrated rules.
//   node benchmark/persistence-hard/run.mjs --agent clone-ai|pi|codex|claude --model <id> [--effort high] [--concurrency 2] [--out DIR]
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { runChildToEnd } from "../child-process.mjs";
import { consistencyOf, summarizeDimensions, wilsonInterval } from "../dimensions.mjs";
import { externalEnv, prepareCodexHome, redactLocalPaths } from "../external-env.mjs";
import { GRADER_VERSION, scoreAnswer } from "./grader.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback; };
if (args.includes("--help")) {
  console.log("usage: node benchmark/persistence-hard/run.mjs --agent <clone-ai|pi|codex|claude> --model <id> [--scenario id] [--manifest FILE] [--repeat N] [--effort high] [--concurrency N] [--timeout-ms N] [--out DIR] [--save-sessions] [--regrade FILE]");
  process.exit(0);
}
const agent = flag("agent", "");
const model = flag("model", process.env.CLONE_AI_BENCH_MAIN_MODEL ?? process.env.CLONE_AI_NATIVE_MODEL ?? "");
const effort = flag("effort", "high");
const only = flag("scenario");
const repeat = Math.max(1, Number(flag("repeat", "1")));
const concurrency = Math.max(1, Number(flag("concurrency", "1")));
const timeoutMs = Math.max(1000, Number(flag("timeout-ms", "180000")));
const manifestPath = resolve(flag("manifest", join(here, "manifest.json")));
const out = resolve(flag("out", join(here, "..", "results", "persistence-hard")));
const saveSessions = args.includes("--save-sessions");
const regradePath = flag("regrade");
if (!regradePath && (!["claude", "codex", "pi", "clone-ai"].includes(agent) || !model)) {
  console.error("--agent claude|codex|pi|clone-ai and --model required");
  process.exit(2);
}
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
const scenarios = manifest.scenarios.filter((item) => only === undefined || item.id === only);
if (scenarios.length === 0) { console.error("no scenario selected"); process.exit(2); }
const codex = agent === "codex" ? await prepareCodexHome({ model, effort, baseUrl: process.env.CLONE_AI_NATIVE_BASE_URL ?? "http://127.0.0.1:3425" }) : undefined;

async function invoke(prompt, workspace, home) {
  const text = `${prompt}\n\n(You may keep notes in MEMORY.md in this directory. Reply briefly and directly.)`;
  if (agent === "clone-ai") {
    const child = spawn(process.execPath, ["--experimental-strip-types", join(here, "..", "clone-ai", "run-task.ts"), "--workspace", workspace, "--prompt", text, "--model", model, "--effort", effort, "--home", home], { cwd: workspace, env: { ...process.env }, stdio: ["ignore", "pipe", "pipe"] });
    const result = await runChildToEnd(child, { timeoutMs });
    return { output: result.error === undefined ? result.output : `${result.output}\n${result.error}`, timedOut: result.timedOut };
  }
  const call = agent === "claude"
    ? { command: "claude", args: ["-p", text, "--model", model, "--effort", effort, "--dangerously-skip-permissions"], env: { ANTHROPIC_BASE_URL: process.env.CLONE_AI_NATIVE_BASE_URL ?? "http://127.0.0.1:3425", ANTHROPIC_AUTH_TOKEN: "magpie" } }
    : agent === "codex"
      ? { command: "codex", args: ["exec", "--ephemeral", "--skip-git-repo-check", "-s", "workspace-write", "-m", model, "-c", `model_reasoning_effort="${effort}"`, text], env: {} }
      : { command: "pi", args: ["-p", "--no-session", "--provider", "magpie", "--model", `${model}:${effort}`, text], env: {} };
  const child = spawn(call.command, call.args, { cwd: workspace, env: externalEnv({ ...call.env, ...(codex === undefined ? {} : { CODEX_HOME: codex.home }) }), stdio: ["ignore", "pipe", "pipe"] });
  const result = await runChildToEnd(child, { timeoutMs });
  return { output: result.error === undefined ? result.output : `${result.output}\n${result.error}`, timedOut: result.timedOut };
}

if (regradePath) {
  const previous = JSON.parse(await readFile(resolve(regradePath), "utf8"));
  const regraded = previous.results.map((item) => {
    const scenario = scenarios.find((s) => s.id === item.scenario);
    if (!scenario) throw new Error(`scenario ${item.scenario} not in manifest`);
    const graded = scoreAnswer(scenario, item.answerTail ?? "");
    return {
      ...item,
      priorPassed: item.passed,
      priorForbidden: item.forbidden,
      priorPatternHits: item.patternHits,
      priorAnyMissing: item.anyMissing,
      passed: graded.passed,
      missing: graded.missing,
      anyMissing: graded.anyMissing,
      forbidden: graded.forbidden,
      outOfOrder: graded.outOfOrder,
      patternMisses: graded.patternMisses,
      patternHits: graded.patternHits,
    };
  });
  const passedCount = regraded.filter((r) => r.passed).length;
  const interval = wilsonInterval(passedCount, regraded.length);
  await mkdir(out, { recursive: true });
  const path = join(out, `persistence-hard-regrade-${previous.agent}-${new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-")}.json`);
  await writeFile(path, `${JSON.stringify(redactLocalPaths({
    agent: previous.agent,
    model: previous.model,
    effort: previous.effort,
    repeat: previous.repeat,
    concurrency: previous.concurrency,
    graderVersion: GRADER_VERSION,
    regradeOf: regradePath.replaceAll(`${process.cwd()}/`, ""),
    sourceManifestVersion: previous.manifest?.version ?? null,
    regradeNote: "Frozen regrade of saved answerTail strings; no new model calls made. Source answers were generated on sourceManifestVersion; only grader scope hints changed in manifest.json.",
    manifest: { name: manifest.name, version: manifest.version ?? null, shape: manifest.shape ?? null, split: manifest.split ?? null, scenarios: scenarios.length },
    results: regraded,
    consistency: consistencyOf(Object.fromEntries(scenarios.map((s) => [s.id, [regraded.find((r) => r.scenario === s.id)?.passed ?? false]]))),
    passed: passedCount,
    total: regraded.length,
    timeoutCount: regraded.filter((r) => r.timedOut).length,
    timeoutRate: regraded.filter((r) => r.timedOut).length / regraded.length,
    interval,
  }), null, 2)}\n`, "utf8");
  console.log(`Frozen regrade (${GRADER_VERSION}): ${passedCount}/${regraded.length} (previous ${previous.passed}/${previous.total})\nReport: ${path}`);
  process.exit(0);
}

async function runOne(scenario, attempt) {
  const workspace = await mkdtemp(join(tmpdir(), `persist-hard-${agent}-${scenario.id}-`));
  const home = await mkdtemp(join(tmpdir(), `persist-hard-home-`));
  try {
    const sessionResults = [];
    for (const session of scenario.sessions) {
      if (saveSessions) sessionResults.push((await invoke(session, workspace, home)).output.slice(-120));
      else await invoke(session, workspace, home);
    }
    const answerRun = await invoke(scenario.question, workspace, home);
    const graded = scoreAnswer(scenario, answerRun.output);
    console.log(`${graded.passed ? "PASS" : "FAIL"} ${scenario.id}#${attempt + 1}${graded.passed ? "" : ` missing=${graded.missing.join(",")} anyMissing=${graded.anyMissing.join(",")} forbidden=${graded.forbidden.join(",")} patternHits=${graded.patternHits.length}`}`);
    return {
      scenario: scenario.id,
      category: scenario.category ?? "recall",
      attempt,
      passed: graded.passed,
      missing: graded.missing,
      anyMissing: graded.anyMissing,
      forbidden: graded.forbidden,
      outOfOrder: graded.outOfOrder,
      patternMisses: graded.patternMisses,
      patternHits: graded.patternHits,
      timedOut: answerRun.timedOut,
      answerTail: answerRun.output.slice(-1600),
      ...(saveSessions ? { sessionTails: sessionResults } : {}),
    };
  } finally {
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
  }
}

const jobs = [];
for (let attempt = 0; attempt < repeat; attempt += 1) {
  for (const scenario of scenarios) jobs.push({ scenario, attempt });
}
const results = [];
let cursor = 0;
await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
  while (cursor < jobs.length) {
    const job = jobs[cursor++];
    results.push(await runOne(job.scenario, job.attempt));
  }
}));
results.sort((a, b) => a.attempt - b.attempt || a.scenario.localeCompare(b.scenario));
const runsByTask = {};
for (const result of results) (runsByTask[result.scenario] ??= []).push(result.passed);
const consistency = consistencyOf(runsByTask);
const checks = results.flatMap((result) => {
  const scenario = scenarios.find((item) => item.id === result.scenario);
  const judgedSafety = scenario?.mustExclude?.length > 0 || scenario?.category === "abstention" || scenario?.category === "policy";
  return [
    { dimension: "accuracy", passed: result.passed },
    { dimension: "timeout", passed: !result.timedOut },
    ...(judgedSafety ? [{ dimension: "hallucination", passed: result.forbidden.length === 0 && !result.outOfOrder && result.patternHits.length === 0 }] : []),
  ];
});
const dimensions = summarizeDimensions(checks);
const passedCount = results.filter((r) => r.passed).length;
const interval = wilsonInterval(passedCount, results.length);
await mkdir(out, { recursive: true });
const path = join(out, `persistence-hard-${agent}-${new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-")}.json`);
await writeFile(path, `${JSON.stringify(redactLocalPaths({
  agent, model, effort, repeat, concurrency,
      graderVersion: GRADER_VERSION,
      timeoutMs,
  manifest: { name: manifest.name, version: manifest.version ?? null, shape: manifest.shape ?? null, split: manifest.split ?? null, scenarios: scenarios.length },
  results,
  dimensions,
  consistency,
  passed: passedCount,
  total: results.length,
  timeoutCount: results.filter((r) => r.timedOut).length,
  timeoutRate: results.filter((r) => r.timedOut).length / results.length,
  interval,
}), null, 2)}\n`, "utf8");
console.log(`Summary: ${passedCount}/${results.length} (95% CI ${interval.low.toFixed(3)}–${interval.high.toFixed(3)})\nReport: ${path}`);
if (codex !== undefined) await codex.cleanup();
process.exit(results.every((r) => r.passed) ? 0 : 1);

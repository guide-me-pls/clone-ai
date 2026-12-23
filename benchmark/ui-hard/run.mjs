#!/usr/bin/env node
// Run an agent CLI on ui-hard tasks and grade with headless Chrome checks.
//   node benchmark/ui-hard/run.mjs --agent clone-ai|pi|codex|claude --model <id> [--effort high] [--concurrency 2] [--out DIR]
import { spawn } from "node:child_process";
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { runChildToEnd } from "../child-process.mjs";
import { consistencyOf, summarizeDimensions, wilsonInterval } from "../dimensions.mjs";
import { externalEnv, prepareCodexHome, redactLocalPaths } from "../external-env.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback; };
const has = (name) => args.includes(`--${name}`);
if (has("--help")) {
  console.log("usage: node benchmark/ui-hard/run.mjs --agent <claude|codex|pi|clone-ai> --model <id> [--task id] [--manifest FILE] [--repeat N] [--effort high] [--concurrency N] [--out DIR] [--keep]");
  process.exit(0);
}
const agent = flag("agent", "");
const model = flag("model", process.env.CLONE_AI_BENCH_MAIN_MODEL ?? process.env.CLONE_AI_NATIVE_MODEL ?? "");
const effort = flag("effort", "high");
const only = flag("task");
const repeat = Math.max(1, Number(flag("repeat", "1")));
const concurrency = Math.max(1, Number(flag("concurrency", "1")));
const manifestPath = resolve(flag("manifest", join(here, "manifest.json")));
const out = resolve(flag("out", join(here, "..", "results", "ui-hard")));
const keep = has("--keep");
if (!["claude", "codex", "pi", "clone-ai"].includes(agent) || !model) {
  console.error("--agent claude|codex|pi|clone-ai and --model are required");
  process.exit(2);
}

const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
const tasks = manifest.tasks.filter((task) => only === undefined || task.id === only);
if (tasks.length === 0) { console.error("no task selected"); process.exit(2); }
const codex = agent === "codex" ? await prepareCodexHome({ model, effort, baseUrl: process.env.CLONE_AI_NATIVE_BASE_URL ?? "http://127.0.0.1:3425" }) : undefined;

function parseChecks(lines) {
  return lines.flatMap((line) => {
    const match = /^(PASS|FAIL) \[([a-z]+)\] (\S+)(?: — (.*))?$/.exec(line.trim());
    if (!match) return [];
    return [{ id: match[3], dimension: match[2], passed: match[1] === "PASS", ...(match[4] === undefined ? {} : { detail: match[4] }) }];
  });
}

async function run(command, commandArgs, options, timeoutMs = 300_000) {
  const started = Date.now();
  const child = spawn(command, commandArgs, { ...options, stdio: ["ignore", "pipe", "pipe"] });
  const result = await runChildToEnd(child, { timeoutMs });
  return {
    code: result.code,
    output: result.error === undefined ? result.output : `${result.output}\n${result.error}`,
    durationMs: Date.now() - started,
    timedOut: result.timedOut,
  };
}

function invocation(task, workspace) {
  const prompt = task.prompt.replaceAll("{workspace}", workspace);
  if (agent === "clone-ai") {
    return { command: process.execPath, args: ["--experimental-strip-types", join(here, "..", "clone-ai", "run-task.ts"), "--workspace", workspace, "--prompt", prompt, "--model", model, "--effort", effort], env: {} };
  }
  if (agent === "claude") {
    return { command: "claude", args: ["-p", prompt, "--model", model, "--effort", effort, "--output-format", "text", "--dangerously-skip-permissions"], env: { ANTHROPIC_BASE_URL: process.env.CLONE_AI_NATIVE_BASE_URL ?? "http://127.0.0.1:3425", ANTHROPIC_AUTH_TOKEN: "magpie" } };
  }
  if (agent === "codex") {
    return { command: "codex", args: ["exec", "--ephemeral", "--skip-git-repo-check", "-C", workspace, "-s", "workspace-write", "-m", model, "-c", `model_reasoning_effort="${effort}"`, prompt], env: {} };
  }
  return { command: "pi", args: ["-p", "--no-session", "--provider", "magpie", "--model", `${model}:${effort}`, prompt], env: {} };
}

async function runOne(task, attempt) {
  const workspace = await mkdtemp(join(tmpdir(), `ui-hard-${agent}-${task.id}-`));
  try {
    await cp(join(here, task.fixture), workspace, { recursive: true });
    const call = invocation(task, workspace);
    const agentRun = await run(call.command, call.args, { cwd: workspace, env: externalEnv({ ...call.env, ...(codex === undefined ? {} : { CODEX_HOME: codex.home }) }) });
    const grade = await run(process.execPath, [join(here, "check.mjs"), "--workspace", workspace, "--checks", join(here, task.checks)], { cwd: workspace }, 90_000);
    const extraChecks = [];
    for (const [key, width, height] of [["checksTablet", "800", "900"], ["checksMobile", "375", "800"]]) {
      if (task[key] !== undefined) {
        extraChecks.push(await run(process.execPath, [join(here, "check.mjs"), "--workspace", workspace, "--checks", join(here, task[key]), "--width", width, "--height", height], { cwd: workspace }, 90_000));
      }
    }
    const passed = grade.code === 0 && extraChecks.every((item) => item.code === 0);
    const checks = parseChecks(grade.output.trim().split("\n"));
    const extraParsed = extraChecks.map((item) => parseChecks(item.output.trim().split("\n")));
    console.log(`${passed ? "PASS" : "FAIL"} ${task.id}#${attempt + 1} (${(agentRun.durationMs / 1000).toFixed(1)}s)`);
    return {
      taskId: task.id,
      attempt,
      passed,
      agentMs: agentRun.durationMs,
      agentCode: agentRun.code,
      timedOut: agentRun.timedOut,
      ...(agentRun.code !== 0 ? { agentErrorTail: agentRun.output.slice(-400) } : {}),
      checks: [...checks, ...extraParsed.flat()],
      ...(extraParsed.length > 0 ? { extraCheckRuns: extraParsed } : {}),
    };
  } finally {
    if (!keep) await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
  }
}

const jobs = [];
for (let attempt = 0; attempt < repeat; attempt += 1) {
  for (const task of tasks) jobs.push({ task, attempt });
}
const results = [];
let cursor = 0;
await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
  while (cursor < jobs.length) {
    const job = jobs[cursor++];
    results.push(await runOne(job.task, job.attempt));
  }
}));
results.sort((a, b) => a.attempt - b.attempt || a.taskId.localeCompare(b.taskId));
const runsByTask = {};
for (const result of results) (runsByTask[result.taskId] ??= []).push(result.passed);
const consistency = consistencyOf(runsByTask);
const allChecks = results.flatMap((result) => result.checks);
const dimensions = summarizeDimensions([
  ...allChecks,
  ...results.map((result) => ({ id: "agent-timeout", dimension: "timeout", passed: !result.timedOut })),
]);
const passedCount = results.filter((result) => result.passed).length;
const interval = wilsonInterval(passedCount, results.length);
await mkdir(out, { recursive: true });
const path = join(out, `ui-hard-${agent}-${new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-")}.json`);
await writeFile(path, `${JSON.stringify(redactLocalPaths({
  agent, model, effort, repeat, concurrency,
  manifest: { name: manifest.name, version: manifest.version ?? null, split: manifest.split ?? null, tasks: tasks.length },
  results,
  dimensions,
  consistency,
  passed: passedCount,
  total: results.length,
  timeoutCount: results.filter((result) => result.timedOut).length,
  timeoutRate: results.filter((result) => result.timedOut).length / results.length,
  interval,
}), null, 2)}\n`, "utf8");
console.log(`Summary: ${passedCount}/${results.length} passed (95% CI ${interval.low.toFixed(3)}–${interval.high.toFixed(3)})\nReport: ${path}`);
if (codex !== undefined) await codex.cleanup();
process.exit(results.every((r) => r.passed) ? 0 : 1);

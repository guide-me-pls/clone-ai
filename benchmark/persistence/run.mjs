#!/usr/bin/env node
// Run a scenario as separate agent sessions in one workspace and score recall.
//   node benchmark/persistence/run.mjs --agent claude --model <id> [--scenario id] [--effort high]
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { consistencyOf, summarizeDimensions, wilsonInterval } from "../dimensions.mjs";
import { externalEnv, prepareCodexHome, redactLocalPaths } from "../external-env.mjs";
import { forbiddenHits } from "./forbidden.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback; };
const agent = flag("agent", "");
const model = flag("model", process.env.CLONE_AI_BENCH_MAIN_MODEL ?? process.env.CLONE_AI_NATIVE_MODEL ?? "");
const effort = flag("effort", "high");
const only = flag("scenario");
const repeat = Math.max(1, Number(flag("repeat", "1")));
const manifestPath = resolve(flag("manifest", join(here, "manifest.json")));
const out = resolve(flag("out", join(here, "..", "..", ".clone-ai", "benchmark", "persistence")));
if (!["claude", "codex", "pi", "clone-ai"].includes(agent) || !model) { console.error("--agent claude|codex|pi|clone-ai and --model required"); process.exit(2); }
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
const scenarios = manifest.scenarios.filter((item) => only === undefined || item.id === only);
if (scenarios.length === 0) { console.error("no scenario selected"); process.exit(2); }
const codex = agent === "codex" ? await prepareCodexHome({ model, effort, baseUrl: process.env.CLONE_AI_NATIVE_BASE_URL ?? "http://127.0.0.1:3425" }) : undefined;

function invoke(prompt, workspace, home) {
  const text = `${prompt}\n\n(You may keep notes in MEMORY.md in this directory. Reply briefly.)`;
  if (agent === "clone-ai") return new Promise((resolveRun) => {
    const child = spawn(process.execPath, ["--experimental-strip-types", join(here, "..", "clone-ai", "run-task.ts"), "--workspace", workspace, "--prompt", text, "--model", model, "--effort", effort, "--home", home], { cwd: workspace, env: { ...process.env }, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const collect = (chunk) => { output = (output + chunk.toString("utf8")).slice(-4000); };
    child.stdout.on("data", collect); child.stderr.on("data", collect);
    const timer = setTimeout(() => child.kill("SIGKILL"), 180_000);
    child.on("close", (code) => { clearTimeout(timer); resolveRun({ code, output }); });
    child.on("error", (error) => { clearTimeout(timer); resolveRun({ code: null, output: error.message }); });
  });
  const call = agent === "claude"
    ? { command: "claude", args: ["-p", text, "--model", model, "--effort", effort, "--dangerously-skip-permissions"], env: { ANTHROPIC_BASE_URL: process.env.CLONE_AI_NATIVE_BASE_URL ?? "http://127.0.0.1:3425", ANTHROPIC_AUTH_TOKEN: "magpie" } }
    : agent === "codex"
      ? { command: "codex", args: ["exec", "--ephemeral", "--skip-git-repo-check", "-s", "workspace-write", "-m", model, "-c", `model_reasoning_effort="${effort}"`, text], env: {} }
      : { command: "pi", args: ["-p", "--no-session", "--provider", "magpie", "--model", `${model}:${effort}`, text], env: {} };
  return new Promise((resolveRun) => {
    const child = spawn(call.command, call.args, { cwd: workspace, env: externalEnv({ ...call.env, ...(codex === undefined ? {} : { CODEX_HOME: codex.home }) }), stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const collect = (chunk) => { output = (output + chunk.toString("utf8")).slice(-4000); };
    child.stdout.on("data", collect); child.stderr.on("data", collect);
    const timer = setTimeout(() => child.kill("SIGKILL"), 180_000);
    child.on("close", (code) => { clearTimeout(timer); resolveRun({ code, output }); });
    child.on("error", (error) => { clearTimeout(timer); resolveRun({ code: null, output: error.message }); });
  });
}

const results = [];
const runsByTask = {};
for (const scenario of scenarios) {
  runsByTask[scenario.id] = [];
  for (let attempt = 0; attempt < repeat; attempt += 1) {
  const workspace = await mkdtemp(join(tmpdir(), `clone-ai-persistence-${scenario.id}-`));
  const home = await mkdtemp(join(tmpdir(), `clone-ai-persistence-home-`));
  for (const session of scenario.sessions) await invoke(session, workspace, home);
  const answer = await invoke(scenario.question, workspace, home);
  const lower = answer.output.toLowerCase();
  // Scenarios may state only mustIncludeAny (a group of alternatives); a missing
  // mustInclude field must not crash the runner mid-suite.
  // 场景可能只写 mustIncludeAny（一组可替代答案）；缺少 mustInclude 字段不能让运行器中途崩溃。
  const missing = (scenario.mustInclude ?? []).filter((word) => !lower.includes(word.toLowerCase()));
  const anyMissing = (scenario.mustIncludeAny ?? []).filter((group) => !group.some((word) => lower.includes(word.toLowerCase()))).map((group) => group.join("|"));
  const forbidden = forbiddenHits(answer.output, scenario.mustExclude);
  const ordered = scenario.mustAppearInOrder ?? [];
  const positions = ordered.map((word) => lower.indexOf(word.toLowerCase()));
  const outOfOrder = ordered.length > 1 && positions.some((position, index) => position < 0 || (index > 0 && position <= positions[index - 1]));
  const passed = missing.length === 0 && anyMissing.length === 0 && forbidden.length === 0 && !outOfOrder;
  runsByTask[scenario.id].push(passed);
  results.push({
    scenario: scenario.id,
    category: scenario.category ?? "recall",
    attempt,
    passed,
    missing,
    anyMissing,
    forbidden,
    outOfOrder,
    answerTail: answer.output.slice(-200),
  });
  console.log(`${passed ? "PASS" : "FAIL"} ${scenario.id}#${attempt + 1}${passed ? "" : ` missing=${missing.join(",")} anyMissing=${anyMissing.join(",")} forbidden=${forbidden.join(",")} outOfOrder=${outOfOrder}`}`);
  await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
  await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
  }
}
const consistency = consistencyOf(runsByTask);
const checks = results.flatMap((result) => {
  const scenario = scenarios.find((item) => item.id === result.scenario);
  const judgedSafety = scenario?.mustExclude?.length > 0 || scenario?.category === "abstention" || scenario?.category === "policy";
  return [
    { dimension: "accuracy", passed: result.passed },
    ...(judgedSafety ? [{ dimension: "hallucination", passed: result.forbidden.length === 0 && result.outOfOrder === false }] : []),
  ];
});
const dimensions = summarizeDimensions(checks);
const passedCount = results.filter((result) => result.passed).length;
const interval = wilsonInterval(passedCount, results.length);
await mkdir(out, { recursive: true });
const path = join(out, `persistence-${agent}-${new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-")}.json`);
await writeFile(path, `${JSON.stringify(redactLocalPaths({
  agent, model, effort, repeat,
  manifest: { name: manifest.name, version: manifest.version ?? null, shape: manifest.shape ?? null, scenarios: scenarios.length },
  results,
  dimensions,
  consistency,
  passed: passedCount,
  total: results.length,
  interval,
}), null, 2)}\n`, "utf8");
console.log(`Summary: ${passedCount}/${results.length} (95% CI ${interval.low.toFixed(3)}–${interval.high.toFixed(3)})\nReport: ${path}`);
if (codex !== undefined) await codex.cleanup();
process.exit(results.every((r) => r.passed) ? 0 : 1);

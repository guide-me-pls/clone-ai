#!/usr/bin/env node
// Ask an agent to ground an instruction in a screenshot and score hit@1.
//   node benchmark/grounding/run.mjs --agent clone-ai --model <id> [--task id] [--effort high] [--image-tools]
import { spawn } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { consistencyOf, summarizeDimensions, wilsonInterval } from "../dimensions.mjs";
import { runChildToEnd } from "../child-process.mjs";
import { externalEnv, prepareCodexHome, redactLocalPaths } from "../external-env.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback; };
const agent = flag("agent", "");
const model = flag("model", process.env.CLONE_AI_BENCH_MAIN_MODEL ?? process.env.CLONE_AI_NATIVE_MODEL ?? "");
const effort = flag("effort", "high");
const only = flag("task");
const repeat = Math.max(1, Number(flag("repeat", "1")));
const imageTools = args.includes("--image-tools");
const manifestPath = resolve(flag("manifest", join(here, "manifest.json")));
const out = resolve(flag("out", join(here, "..", "..", ".clone-ai", "benchmark", "grounding")));
if (!["claude", "codex", "pi", "clone-ai"].includes(agent) || !model) { console.error("--agent claude|codex|pi|clone-ai and --model required"); process.exit(2); }
if (imageTools && agent !== "clone-ai") { console.error("--image-tools currently applies only to --agent clone-ai"); process.exit(2); }
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
const cases = manifest.cases.filter((item) => only === undefined || item.id === only);
if (cases.length === 0) { console.error("no case selected"); process.exit(2); }
const codex = agent === "codex" ? await prepareCodexHome({ model, effort, baseUrl: process.env.CLONE_AI_NATIVE_BASE_URL ?? "http://127.0.0.1:3425" }) : undefined;
const externalCwd = agent === "clone-ai" ? undefined : await mkdtemp(join(tmpdir(), "clone-ai-grounding-cwd-"));

async function askCloneAi(imagePath, prompt) {
  const workspace = await mkdtemp(join(tmpdir(), "clone-ai-grounding-workspace-"));
  const home = await mkdtemp(join(tmpdir(), "clone-ai-grounding-home-"));
  const tracePath = join(workspace, "tool-trace.json");
  try {
    const child = spawn(process.execPath, [
      "--experimental-strip-types", join(here, "..", "clone-ai", "run-task.ts"),
      "--workspace", workspace, "--prompt", prompt, "--model", model, "--effort", effort,
      "--image", imagePath, "--home", home, "--timeout-ms", "180000", "--trace", tracePath,
      ...(imageTools ? [] : ["--no-image-tools"]),
    ], { cwd: workspace, env: { ...process.env }, stdio: ["ignore", "pipe", "pipe"] });
    const response = await runChildToEnd(child, { timeoutMs: 190_000 });
    const trace = await readFile(tracePath, "utf8").then((value) => JSON.parse(value)).catch(() => ({ tools: [] }));
    return {
      code: response.code,
      text: response.timedOut ? `${response.output}\n${response.error ?? "Timed out."}` : response.output,
      timedOut: response.timedOut,
      tools: Array.isArray(trace.tools) ? trace.tools : [],
    };
  } finally {
    await Promise.all([
      rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }),
      rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }),
    ]).catch(() => undefined);
  }
}

async function ask(caseItem) {
  const imagePath = join(here, caseItem.image);
  if (agent === "clone-ai") {
    const prompt = imageTools
      ? `The attached image is a ${caseItem.size[0]}x${caseItem.size[1]} screenshot. `
        + `Find: ${caseItem.instruction}. You may call view_image to inspect an enlarged crop. For a spreadsheet cell with explicit row/column labels, call table_cell_point and copy its returned point verbatim. `
        + "For an entire spreadsheet row/column, a row selected by a value in a named column, or a named column header, call table_label_point and copy its returned point verbatim. "
        + "For an explicit panel or tool-menu edge collapse arrow, you may call vertical_handle_point and copy its returned point verbatim. "
        + "Do not run shell commands, read files, or use any other tool. Reply with ONLY a JSON array [x, y] of the click point in image pixels."
      : `The attached image is a ${caseItem.size[0]}x${caseItem.size[1]} screenshot. `
        + `Find: ${caseItem.instruction}. Reply with ONLY a JSON array [x, y] of the click point in image pixels. `
        + "Do not use tools, shell commands, or filesystem reads; answer directly from the attached image.";
    return askCloneAi(imagePath, prompt);
  }
  const externalImage = join(externalCwd, "screenshot.png");
  await copyFile(imagePath, externalImage);
  const prompt = agent === "claude"
    ? `The image at ${externalImage} is a ${caseItem.size[0]}x${caseItem.size[1]} screenshot. Use the Read tool at most once to view it. Find: ${caseItem.instruction}. Reply with ONLY a JSON array [x, y] of the click point in image pixels. Do not run shell commands or use other tools.`
    : `The attached image is a ${caseItem.size[0]}x${caseItem.size[1]} screenshot. Find: ${caseItem.instruction}. Reply with ONLY a JSON array [x, y] of the click point in image pixels. Do not use tools, shell commands, or filesystem reads; answer directly from the attached image.`;
  const call = agent === "claude"
    ? { command: "claude", args: ["-p", prompt, "--model", model, "--effort", effort, "--tools", "Read", "--dangerously-skip-permissions"], env: { ANTHROPIC_BASE_URL: process.env.CLONE_AI_NATIVE_BASE_URL ?? "http://127.0.0.1:3425", ANTHROPIC_AUTH_TOKEN: "magpie" } }
    : agent === "codex"
      ? { command: "codex", args: ["exec", "--ephemeral", "--skip-git-repo-check", "-s", "read-only", "-m", model, "-c", `model_reasoning_effort="${effort}"`, "-i", externalImage, "--", prompt], env: {} }
      : { command: "pi", args: ["-p", "--no-session", "--no-tools", "--no-extensions", "--no-mcp", "--no-skills", "--no-context-files", "--no-prompt-templates", "--no-themes", "--provider", "magpie", "--model", `${model}:${effort}`, `@${externalImage}`, prompt], env: {} };
  const child = spawn(call.command, call.args, {
    ...(externalCwd === undefined ? {} : { cwd: externalCwd }),
    env: externalEnv({ ...call.env, ...(codex === undefined ? {} : { CODEX_HOME: codex.home }) }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  const response = await runChildToEnd(child, { timeoutMs: 180_000 });
  return {
    code: response.code,
    text: response.timedOut ? `${response.output}\n${response.error ?? "Timed out."}` : response.output,
    timedOut: response.timedOut,
    tools: [],
  };
}

const results = [];
const runsByTask = {};
const firstHits = [];
for (const caseItem of cases) {
  runsByTask[caseItem.id] = [];
  for (let attempt = 0; attempt < repeat; attempt += 1) {
  const startedAt = Date.now();
  const response = await ask(caseItem);
  const durationMs = Date.now() - startedAt;
  const match = /\[\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\]/.exec(response.text);
  const point = match ? [Number(match[1]), Number(match[2])] : undefined;
  const bbox = caseItem.bbox;
  const hit = point !== undefined && point[0] >= bbox[0] && point[0] <= bbox[2] && point[1] >= bbox[1] && point[1] <= bbox[3];
  const tools = response.tools ?? [];
  const toolsUsed = [...new Set(tools.map((tool) => tool.tool).filter((name) => typeof name === "string"))];
  runsByTask[caseItem.id].push(hit);
  if (attempt === 0) firstHits.push(hit);
  results.push({
    task: caseItem.id,
    attempt,
    hit,
    dimension: "accuracy",
    formatOk: point !== undefined,
    timedOut: response.timedOut === true,
    point,
    durationMs,
    toolsUsed,
    toolCallCount: tools.length,
    toolErrors: tools.filter((tool) => tool.isError === true).length,
    tail: response.text.slice(-300),
  });
  console.log(`${response.timedOut ? "TIMEOUT" : hit ? "PASS" : "FAIL"} ${caseItem.id}#${attempt + 1}${point ? ` @ ${point.join(",")}` : " (no point parsed)"}${toolsUsed.length === 0 ? "" : ` [${toolsUsed.join(",")}]`} ${durationMs}ms`);
  }
}
const consistency = consistencyOf(runsByTask);
const dimensions = summarizeDimensions(results.flatMap((result) => [
  { dimension: "accuracy", passed: result.hit },
  { dimension: "format", passed: result.formatOk },
  { dimension: "timeout", passed: !result.timedOut },
]));
const firstAttemptHitAt1 = firstHits.length === 0 ? 0 : firstHits.filter(Boolean).length / firstHits.length;
const hitAt1 = wilsonInterval(firstHits.filter(Boolean).length, firstHits.length);
const attemptInterval = wilsonInterval(results.filter((result) => result.hit).length, results.length);
const durations = results.map((result) => result.durationMs).sort((left, right) => left - right);
const p50DurationMs = durations.length === 0 ? null : durations[Math.floor((durations.length - 1) / 2)] ?? null;
await mkdir(out, { recursive: true });
const path = join(out, `grounding-${agent}-${new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-")}.json`);
await writeFile(path, `${JSON.stringify(redactLocalPaths({
  agent, model, effort, repeat,
  imageTools,
  manifest: { name: manifest.name, version: manifest.version ?? null, split: manifest.split ?? null, source: manifest.source ?? null, cases: cases.length },
  results,
  hitAt1: firstAttemptHitAt1,
  hitAt1Interval: hitAt1,
  attemptPassRate: results.filter((r) => r.hit).length / results.length,
  attemptInterval,
  formatOkRate: results.filter((r) => r.formatOk).length / results.length,
  toolCallRate: results.filter((r) => r.toolsUsed.length > 0).length / results.length,
  averageToolCalls: results.reduce((sum, r) => sum + r.toolCallCount, 0) / results.length,
  toolErrors: results.reduce((sum, r) => sum + r.toolErrors, 0),
  timeoutCount: results.filter((result) => result.timedOut).length,
  timeoutRate: results.filter((result) => result.timedOut).length / results.length,
  averageDurationMs: Math.round(results.reduce((sum, r) => sum + r.durationMs, 0) / results.length),
  p50DurationMs,
  dimensions,
  consistency,
}), null, 2)}\n`, "utf8");
console.log(`hit@1 ${firstHits.filter(Boolean).length}/${firstHits.length} (95% CI ${hitAt1.low.toFixed(3)}–${hitAt1.high.toFixed(3)})\nReport: ${path}`);
if (externalCwd !== undefined) await rm(externalCwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
if (codex !== undefined) await codex.cleanup();
process.exit(results.every((r) => r.hit) ? 0 : 1);

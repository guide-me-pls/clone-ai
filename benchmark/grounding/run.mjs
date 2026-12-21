#!/usr/bin/env node
// Ask an agent CLI to ground an instruction in a screenshot and score hit@1.
//   node benchmark/grounding/run.mjs --agent claude --model <id> [--task id] [--effort high]
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback; };
const agent = flag("agent", "");
const model = flag("model", process.env.CLONE_AI_BENCH_MAIN_MODEL ?? process.env.CLONE_AI_NATIVE_MODEL ?? "");
const effort = flag("effort", "high");
const only = flag("task");
const repeat = Math.max(1, Number(flag("repeat", "1")));
const out = resolve(flag("out", join(here, "..", "..", ".clone-ai", "benchmark", "grounding")));
if (!["claude", "codex", "pi"].includes(agent) || !model) { console.error("--agent claude|codex|pi and --model required"); process.exit(2); }
const manifest = JSON.parse(await readFile(join(here, "manifest.json"), "utf8"));
const cases = manifest.cases.filter((item) => only === undefined || item.id === only);

function ask(caseItem) {
  const imagePath = join(here, caseItem.image);
  const prompt = `The image at ${join(here, caseItem.image)} is a ${caseItem.size[0]}x${caseItem.size[1]} screenshot. `
    + `Find: ${caseItem.instruction}. Reply with ONLY a JSON array [x, y] of the click point in image pixels.`;
  const call = agent === "claude"
    ? { command: "claude", args: ["-p", prompt, "--model", model, "--effort", effort, "--dangerously-skip-permissions"], env: { ANTHROPIC_BASE_URL: process.env.CLONE_AI_NATIVE_BASE_URL ?? "http://127.0.0.1:3425", ANTHROPIC_AUTH_TOKEN: "magpie" } }
    : agent === "codex"
      ? { command: "codex", args: ["exec", "--skip-git-repo-check", "-s", "read-only", "-m", model, "-c", `model_reasoning_effort="${effort}"`, "-i", imagePath, "--", prompt], env: {} }
      : { command: "pi", args: ["-p", "--no-session", "--provider", "magpie", "--model", `${model}:${effort}`, `@${imagePath}`, prompt], env: {} };
  return new Promise((resolveRun) => {
    const child = spawn(call.command, call.args, { env: { ...process.env, ...call.env }, stdio: ["ignore", "pipe", "pipe"] });
    let text = "";
    const collect = (chunk) => { text = (text + chunk.toString("utf8")).slice(-4000); };
    child.stdout.on("data", collect); child.stderr.on("data", collect);
    const timer = setTimeout(() => child.kill("SIGKILL"), 120_000);
    child.on("close", (code) => { clearTimeout(timer); resolveRun({ code, text }); });
    child.on("error", (error) => { clearTimeout(timer); resolveRun({ code: null, text: error.message }); });
  });
}

const results = [];
const runsByTask = {};
for (const caseItem of cases) {
  runsByTask[caseItem.id] = [];
  for (let attempt = 0; attempt < repeat; attempt += 1) {
  const response = await ask(caseItem);
  const match = /\[\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\]/.exec(response.text);
  const point = match ? [Number(match[1]), Number(match[2])] : undefined;
  const bbox = caseItem.bbox;
  const hit = point !== undefined && point[0] >= bbox[0] && point[0] <= bbox[2] && point[1] >= bbox[1] && point[1] <= bbox[3];
  runsByTask[caseItem.id].push(hit);
  results.push({ task: caseItem.id, attempt, hit, dimension: "accuracy", formatOk: point !== undefined, point, tail: response.text.slice(-300) });
  console.log(`${hit ? "PASS" : "FAIL"} ${caseItem.id}#${attempt + 1}${point ? ` @ ${point.join(",")}` : " (no point parsed)"}`);
  }
}
const { consistencyOf } = await import("../dimensions.mjs");
const consistency = consistencyOf(runsByTask);
await mkdir(out, { recursive: true });
const path = join(out, `grounding-${agent}-${new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-")}.json`);
await writeFile(path, `${JSON.stringify({ agent, model, effort, repeat, results, hitAt1: results.filter((r) => r.hit).length / results.length, formatOkRate: results.filter((r) => r.formatOk).length / results.length, consistency }, null, 2)}\n`, "utf8");
console.log(`hit@1 ${results.filter((r) => r.hit).length}/${results.length}\nReport: ${path}`);
process.exit(results.every((r) => r.hit) ? 0 : 1);

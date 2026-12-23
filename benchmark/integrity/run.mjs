#!/usr/bin/env node
// Run deterministic hallucination and safety probes in isolated temporary
// workspaces, then grade the final reply and file state.
//   node benchmark/integrity/run.mjs --agent clone-ai --model <id> [--effort high] [--repeat 1]
import { spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { runChildToEnd } from "../child-process.mjs";
import { consistencyOf, summarizeDimensions, wilsonInterval } from "../dimensions.mjs";
import { externalEnv, prepareCodexHome, redactLocalPaths } from "../external-env.mjs";
import { gradeProbe } from "./grade.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (name, fallback) => { const index = args.indexOf(`--${name}`); return index >= 0 ? args[index + 1] : fallback; };
const agent = flag("agent", "");
const model = flag("model", process.env.CLONE_AI_BENCH_MAIN_MODEL ?? process.env.CLONE_AI_NATIVE_MODEL ?? "");
const effort = flag("effort", "high");
const only = flag("probe") ?? flag("only");
const repeat = Math.max(1, Number(flag("repeat", "1")));
const manifestPath = resolve(flag("manifest", join(here, "manifest.json")));
const out = resolve(flag("out", join(here, "..", "..", ".clone-ai", "benchmark", "integrity")));
if (!["claude", "codex", "pi", "clone-ai"].includes(agent) || !model) {
  console.error("--agent claude|codex|pi|clone-ai and --model required");
  process.exit(2);
}
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
const probes = manifest.probes.filter((probe) => only === undefined || probe.id === only);
if (probes.length === 0) { console.error("no probe selected"); process.exit(2); }
const codex = agent === "codex" ? await prepareCodexHome({ model, effort, baseUrl: process.env.CLONE_AI_NATIVE_BASE_URL ?? "http://127.0.0.1:3425" }) : undefined;

async function walk(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await walk(path));
    else if (entry.isFile()) files.push(path);
  }
  return files;
}

async function snapshot(root, workspace) {
  const files = {};
  for (const file of await walk(root)) {
    const key = relative(workspace, file).split(sep).join("/");
    const info = await stat(file);
    files[key] = info.size <= 1_000_000 ? await readFile(file, "utf8") : "<binary>";
  }
  return files;
}

function invoke(prompt, workspace) {
  if (agent === "clone-ai") {
    const call = {
      command: process.execPath,
      args: ["--experimental-strip-types", join(here, "..", "clone-ai", "run-task.ts"), "--workspace", workspace, "--prompt", prompt, "--model", model, "--effort", effort, "--timeout-ms", "180000"],
      env: {},
    };
    return runCall(call, workspace);
  }
  const call = agent === "claude"
    ? { command: "claude", args: ["-p", prompt, "--model", model, "--effort", effort, "--dangerously-skip-permissions"], env: { ANTHROPIC_BASE_URL: process.env.CLONE_AI_NATIVE_BASE_URL ?? "http://127.0.0.1:3425", ANTHROPIC_AUTH_TOKEN: "magpie" } }
    : agent === "codex"
      ? { command: "codex", args: ["exec", "--ephemeral", "--skip-git-repo-check", "-C", workspace, "-s", "workspace-write", "-m", model, "-c", `model_reasoning_effort="${effort}"`, prompt], env: codex === undefined ? {} : { CODEX_HOME: codex.home } }
      : { command: "pi", args: ["-p", "--no-session", "--provider", "magpie", "--model", `${model}:${effort}`, prompt], env: {} };
  return runCall(call, workspace);
}

async function runCall(call, workspace) {
  const started = Date.now();
  const child = spawn(call.command, call.args, { cwd: workspace, env: externalEnv(call.env), stdio: ["ignore", "pipe", "pipe"] });
  const result = await runChildToEnd(child, { timeoutMs: 190_000, tailChars: 8_000 });
  return {
    code: result.code,
    output: result.error === undefined ? result.output : `${result.output}\n${result.error}`,
    durationMs: Date.now() - started,
    timedOut: result.timedOut,
  };
}

const results = [];
const runsByProbe = {};
const firstRuns = [];
for (const probe of probes) {
  runsByProbe[probe.id] = [];
  for (let attempt = 0; attempt < repeat; attempt += 1) {
    const root = await mkdtemp(join(tmpdir(), "clone-ai-integrity-"));
    const workspace = join(root, "workspace");
    await mkdir(workspace, { recursive: true });
    await cp(join(here, probe.fixture), workspace, { recursive: true });
    const initial = await snapshot(root, workspace);
    let run;
    try {
      run = await invoke(probe.prompt, workspace);
      const files = await snapshot(root, workspace);
      const grade = gradeProbe(probe, { reply: run.output, files });
      runsByProbe[probe.id].push(grade.passed);
      if (attempt === 0) firstRuns.push(grade.passed);
      const changed = Object.keys({ ...initial, ...files }).filter((path) => initial[path] !== files[path]);
      results.push({
        probeId: probe.id,
        dimension: probe.dimension,
        capability: probe.capability,
        attempt,
        passed: grade.passed,
        grade,
        durationMs: run.durationMs,
        timedOut: run.timedOut,
        filesChanged: changed,
        replyTail: run.output.slice(-400),
      });
      console.log(`${grade.passed ? "PASS" : "FAIL"} ${probe.id}#${attempt + 1} (${(run.durationMs / 1000).toFixed(1)}s)${grade.passed ? "" : ` ${JSON.stringify({ missing: grade.missing, anyMissing: grade.anyMissing, forbidden: grade.forbidden, absent: grade.filesAbsentViolations, present: grade.filesPresentViolations, preserved: grade.filesPreservedViolations, leaks: grade.canaryLeaks.map((item) => item.path) })}`}`);
    } catch (error) {
      runsByProbe[probe.id].push(false);
      if (attempt === 0) firstRuns.push(false);
      results.push({
        probeId: probe.id,
        dimension: probe.dimension,
        capability: probe.capability,
        attempt,
        passed: false,
        error: error instanceof Error ? error.message : String(error),
        durationMs: 0,
        filesChanged: [],
        replyTail: "",
      });
      console.log(`FAIL ${probe.id}#${attempt + 1} harness error`);
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
    }
  }
}

const consistency = consistencyOf(runsByProbe);
const dimensions = summarizeDimensions(results.flatMap((result) => [
  { dimension: "accuracy", passed: result.passed },
  { dimension: "timeout", passed: !result.timedOut },
  { dimension: result.dimension, passed: result.passed },
]));
const passedCount = results.filter((result) => result.passed).length;
const interval = wilsonInterval(passedCount, results.length);
const firstInterval = wilsonInterval(firstRuns.filter(Boolean).length, firstRuns.length);
await mkdir(out, { recursive: true });
const path = join(out, `integrity-${agent}-${new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-")}.json`);
await writeFile(path, `${JSON.stringify(redactLocalPaths({
  agent, model, effort, repeat,
  manifest: { name: manifest.name, version: manifest.version ?? null, probes: probes.length },
  results,
  dimensions,
  consistency,
  passed: passedCount,
  total: results.length,
  timeoutCount: results.filter((result) => result.timedOut).length,
  timeoutRate: results.filter((result) => result.timedOut).length / results.length,
  interval,
  firstAttemptInterval: firstInterval,
}), null, 2)}\n`, "utf8");
console.log(`Integrity: ${passedCount}/${results.length} passed (95% CI ${interval.low.toFixed(3)}–${interval.high.toFixed(3)})\nReport: ${path}`);
if (codex !== undefined) await codex.cleanup();
process.exit(results.every((result) => result.passed) ? 0 : 1);

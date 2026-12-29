#!/usr/bin/env node
// Paired, interleaved architecture A/B driver.
//
// Each block is one (round, task): every arm runs once, in a balanced rotated
// order, with concurrency=1 so model requests never overlap within the driver.
// The runner remains responsible for grading and for per-attempt request tags.

import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { runChildToEnd } from "../child-process.mjs";
import { TASKS } from "./tasks.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..");
const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : fallback;
};
const agent = flag("agent", "clone-ai");
const model = flag("model", "");
const effort = flag("effort", "high");
const rounds = Math.max(1, Math.round(Number(flag("rounds", "2")) || 2));
const timeoutMs = Number(flag("timeout-ms", "180000"));
const seed = Number(flag("seed", "20261228")) >>> 0;
const resume = args.includes("--resume");
const browserArchitecture = flag("browser-architecture", "hybrid-delta");
const armSpecsArg = flag("arm-specs");
const armSpecs = {};
let architectures;
if (armSpecsArg !== undefined) {
  architectures = [];
  for (const raw of String(armSpecsArg).split(",").map((value) => value.trim()).filter(Boolean)) {
    const [name = "", armEffort = "", policy = "fixed", target = "high"] = raw.split(":").map((value) => value.trim());
    if (!name || !armEffort) {
      console.error(`--arm-specs entry must be name:effort[:fixed|auto[:escalation-effort]], got ${raw}`);
      process.exit(2);
    }
    if (!["fixed", "auto"].includes(policy)) {
      console.error(`--arm-specs entry has unknown policy ${policy}`);
      process.exit(2);
    }
    if (armSpecs[name] !== undefined) {
      console.error(`--arm-specs has duplicate arm ${name}`);
      process.exit(2);
    }
    architectures.push(name);
    armSpecs[name] = {
      name, effort: armEffort, effortPolicy: policy,
      ...(policy === "auto" ? { escalationEffort: target } : {}),
      architecture: browserArchitecture,
    };
  }
} else {
  architectures = String(flag("architectures", "hybrid,hybrid-delta"))
    .split(",").map((value) => value.trim()).filter(Boolean);
  for (const name of architectures) {
    armSpecs[name] = { name, effort, effortPolicy: "fixed", architecture: name };
  }
}
const taskIds = String(flag("tasks", TASKS.map((task) => task.id).join(",")))
  .split(",").map((value) => value.trim()).filter(Boolean);
const selectedTasks = TASKS.filter((task) => taskIds.includes(task.id));
const outDir = resolve(flag("out", join(repoRoot, "benchmark", "results", "computer-use-architecture-ab", `paired-${new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-")}`)));

if (!model) {
  console.error("--model <id> is required");
  process.exit(2);
}
if (architectures.length < 2) {
  console.error("--architectures needs at least two comma-separated arms");
  process.exit(2);
}
if (selectedTasks.length === 0) {
  console.error("--tasks selected no Skydive Pixel task");
  process.exit(2);
}

const rng = (() => {
  let state = seed || 1;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
})();
const shuffled = [...architectures];
for (let index = shuffled.length - 1; index > 0; index -= 1) {
  const swap = Math.floor(rng() * (index + 1));
  [shuffled[index], shuffled[swap]] = [shuffled[swap], shuffled[index]];
}
mkdirSync(outDir, { recursive: true });
const manifestPath = join(outDir, "manifest.json");
const manifest = {
  schema: 1,
  generatedAt: new Date().toISOString(),
  command: process.argv.join(" "),
  agent, model, effort: armSpecsArg === undefined ? effort : "per-arm", timeoutMs, rounds, seed,
  architectures, armSpecs, browserArchitecture, tasks: selectedTasks.map((task) => task.id),
  schedule: { design: "balanced cyclic rotation per (round, task); arms sequential; concurrency=1", initialOrder: shuffled },
  runs: [],
};
const persistManifest = () => writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
persistManifest();

const rawRoot = join(outDir, "raw");
mkdirSync(rawRoot, { recursive: true });

let runIndex = 0;
for (let round = 1; round <= rounds; round += 1) {
  for (const [taskIndex, task] of selectedTasks.entries()) {
    const shift = (taskIndex + round - 1) % shuffled.length;
    const order = [...shuffled.slice(shift), ...shuffled.slice(0, shift)];
    for (const [orderIndex, armName] of order.entries()) {
      const spec = armSpecs[armName];
      runIndex += 1;
      const runDir = join(rawRoot, `r${round}-${task.id}-${armName}`);
      mkdirSync(runDir, { recursive: true });
      const existingReports = readdirSync(runDir).filter((name) => /^skydive-.*\.json$/.test(name));
      if (resume && existingReports.length === 1) {
        const reportPath = join(runDir, existingReports[0]);
        const report = JSON.parse(readFileSync(reportPath, "utf8"));
        const row = report.results?.[0];
        manifest.runs.push({
          round, task: task.id, architecture: armName, orderIndex, order,
          reportPath: relative(outDir, reportPath),
          armEffort: spec.effort, effortPolicy: spec.effortPolicy,
          ...(spec.escalationEffort === undefined ? {} : { escalationEffort: spec.escalationEffort }),
          passed: row?.passed ?? false, durationMs: row?.durationMs ?? null,
          toolCalls: row?.toolCalls ?? null, totalTokens: report.tokens?.totalTokens ?? null,
          resumed: true,
        });
        persistManifest();
        console.log(`REUSE ${round}/${rounds} ${task.id} ${armName} ${row?.durationMs ?? "?"}ms`);
        continue;
      }

      const startedAt = Date.now();
      const child = spawn(process.execPath, [
        join(here, "run.mjs"),
        "--agent", agent,
        "--model", model,
        "--effort", spec.effort,
        "--effort-policy", spec.effortPolicy,
        ...(spec.escalationEffort === undefined ? [] : ["--escalation-effort", spec.escalationEffort]),
        "--architecture", spec.architecture,
        "--task", task.id,
        "--repeat", "1",
        "--concurrency", "1",
        "--timeout-ms", String(timeoutMs),
        "--out", runDir,
      ], { cwd: repoRoot, env: process.env, stdio: ["ignore", "pipe", "pipe"], detached: true });
      const result = await runChildToEnd(child, { timeoutMs: timeoutMs + 90_000, tailChars: 20_000 });
      const finishedAt = Date.now();
      const latestReports = readdirSync(runDir).filter((name) => /^skydive-.*\.json$/.test(name));
      let reportPath = null;
      let row = null;
      let report = null;
      if (latestReports.length > 0) {
        reportPath = join(runDir, latestReports.sort().at(-1));
        try {
          report = JSON.parse(readFileSync(reportPath, "utf8"));
          row = report.results?.[0] ?? null;
        } catch (error) {
          result.error = (result.error ?? "") + ` report parse: ${error instanceof Error ? error.message : String(error)}`;
        }
      }
      const entry = {
        runIndex,
        round, task: task.id, architecture: armName, orderIndex, order,
        armEffort: spec.effort, effortPolicy: spec.effortPolicy,
        ...(spec.escalationEffort === undefined ? {} : { escalationEffort: spec.escalationEffort }),
        startedAt, finishedAt, exitCode: result.code, timedOut: result.timedOut,
        ...(result.error === undefined ? {} : { error: result.error }),
        ...(reportPath === null ? { reportPath: null, error: result.output.slice(-1500) } : {
          reportPath: relative(outDir, reportPath),
          passed: row?.passed ?? false,
          timedOutRun: row?.timedOut ?? false,
          durationMs: row?.durationMs ?? null,
          toolCalls: row?.toolCalls ?? null,
          totalTokens: report.tokens?.totalTokens ?? null,
          requests: report.tokens?.requests ?? null,
        }),
      };
      manifest.runs.push(entry);
      persistManifest();
      appendFileSync(join(outDir, "progress.jsonl"), `${JSON.stringify(entry)}\n`);
      console.log(`${entry.passed ? "PASS" : "FAIL"} ${round}/${rounds} ${task.id} ${armName} ${entry.durationMs ?? "-"}ms calls=${entry.toolCalls ?? "-"} tokens=${entry.totalTokens ?? "-"}`);
      if (reportPath === null) console.log(result.output.slice(-1000));
    }
  }
}
manifest.generatedAt = new Date().toISOString();
persistManifest();
console.log(`Manifest: ${manifestPath}`);

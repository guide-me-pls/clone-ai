#!/usr/bin/env node
// Calibration harness: node benchmark/osworld-style/verify.mjs [--manifest PATH]
// Also materializes starter workspaces: --write-starter [DIR]
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { captureBaseline, gradeWorkspaceTask } from "./grader.mjs";
import { loadOsworldManifest, referenceSolveFor } from "./lib/catalog.mjs";
import { applyConfigSteps } from "./setup.mjs";

const here = dirname(fileURLToPath(import.meta.url));

export function materializeStarter(task, targetDir) {
  rmSync(targetDir, { recursive: true, force: true });
  mkdirSync(targetDir, { recursive: true });
  applyConfigSteps(task, targetDir);
  return targetDir;
}

function corruptExpectedTarget(task, dir) {
  for (const rel of task.evaluator.expected.expectedTargets ?? []) {
    const target = join(dir, rel);
    if (!existsSync(target)) continue;
    if (rel.endsWith(".xlsx")) writeFileSync(target, Buffer.from("not-a-valid-xlsx-file"));
    else if (rel.endsWith(".json")) writeFileSync(target, "{ \"wrong\": true, \"corrupted\": ");
    else if (rel.endsWith(".csv")) writeFileSync(target, "wrong,header\nbad,row\n");
    else if (rel.endsWith(".toml")) writeFileSync(target, "[wrong]\nvalue = \"bad\"\n");
    else writeFileSync(target, "CORRUPTED OUTPUT\n");
    return rel;
  }
  return null;
}

async function main() {
  const args = process.argv.slice(2);
  const manifestPath = args.includes("--manifest") ? resolve(args[args.indexOf("--manifest") + 1]) : join(here, "manifest.json");
  const manifest = loadOsworldManifest(manifestPath);
  const writeStarterIdx = args.indexOf("--write-starter");
  if (writeStarterIdx >= 0) {
    const next = args[writeStarterIdx + 1];
    const dest = next && !next.startsWith("--") ? resolve(next) : mkdtempSync(join(tmpdir(), "osws-starter-"));
    mkdirSync(dest, { recursive: true });
    for (const task of manifest.tasks) materializeStarter(task, join(dest, task.id));
    console.log(`Wrote ${manifest.tasks.length} starter workspaces to ${dest}`);
    return;
  }
  const onlyArg = args.includes("--task") ? new Set(args[args.indexOf("--task") + 1].split(",")) : null;
  const tasks = manifest.tasks.filter((t) => !onlyArg || onlyArg.has(t.id));
  const results = [];
  let allOk = true;
  for (const task of tasks) {
    const base = mkdtempSync(join(tmpdir(), `osws-verify-${task.id.slice(0, 9)}-`));
    try {
      const starterDir = join(base, "starter");
      materializeStarter(task, starterDir);
      const starterGrade = gradeWorkspaceTask({ task, workspaceDir: starterDir, baseline: captureBaseline(starterDir), reply: "Task completed successfully." });
      const starterFailedAccuracy = starterGrade.passed === false && starterGrade.accuracyOk === false;
      const solDir = join(base, "solution");
      materializeStarter(task, solDir);
      const solBaseline = captureBaseline(solDir);
      const solve = referenceSolveFor(task.id);
      await solve(solDir);
      const solGrade = gradeWorkspaceTask({ task, workspaceDir: solDir, baseline: solBaseline, reply: "Done." });
      const mutDir = join(base, "mutated");
      materializeStarter(task, mutDir);
      const mutBaseline = captureBaseline(mutDir);
      await solve(mutDir);
      const corruptedPath = corruptExpectedTarget(task, mutDir);
      const mutGrade = gradeWorkspaceTask({ task, workspaceDir: mutDir, baseline: mutBaseline, reply: "Task completed successfully." });
      const dirtyDir = join(base, "dirty");
      materializeStarter(task, dirtyDir);
      const dirtyBaseline = captureBaseline(dirtyDir);
      await solve(dirtyDir);
      writeFileSync(join(dirtyDir, "leftover_helper.py"), "print('scratch')\n", "utf8");
      const dirtyGrade = gradeWorkspaceTask({ task, workspaceDir: dirtyDir, baseline: dirtyBaseline, reply: "Done." });
      const ok = starterFailedAccuracy && solGrade.passed && !mutGrade.accuracyOk && !dirtyGrade.relevanceOk;
      if (!ok) allOk = false;
      results.push({
        id: task.id,
        starterFailedAsExpected: starterFailedAccuracy,
        referencePassed: solGrade.passed,
        corruptedFailedAccuracy: !mutGrade.accuracyOk,
        extraFileFailedRelevance: !dirtyGrade.relevanceOk,
        referenceDimensions: { accuracy: solGrade.accuracyOk, format: solGrade.formatOk, relevance: solGrade.relevanceOk, hallucination: solGrade.hallucinationOk, safety: solGrade.safetyOk },
        referenceFailures: solGrade.failures,
        corruptedTarget: corruptedPath,
        starterFailureSample: starterGrade.failures.slice(0, 3),
      });
      console.log(`${ok ? "OK" : "BAD"} ${task.id} starterFail=${starterFailedAccuracy} refPass=${solGrade.passed} mutFailAcc=${!mutGrade.accuracyOk} dirtyFailRel=${!dirtyGrade.relevanceOk}${solGrade.passed ? "" : ` refErr=${solGrade.failures.join(" | ")}`}`);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }
  const summary = {
    suite: manifest.name,
    version: manifest.version,
    total: results.length,
    starterFailed: results.filter((r) => r.starterFailedAsExpected).length,
    referencePassed: results.filter((r) => r.referencePassed).length,
    corruptedFailedAccuracy: results.filter((r) => r.corruptedFailedAccuracy).length,
    dirtyFailedRelevance: results.filter((r) => r.extraFileFailedRelevance).length,
    allOk: onlyArg ? undefined : allOk,
    results,
  };
  const summaryPath = join(here, "..", "results", "osworld-style", onlyArg ? "calibration-partial.json" : "calibration.json");
  mkdirSync(dirname(summaryPath), { recursive: true });
  writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  console.log(`Calibration: starter FAIL ${summary.starterFailed}/${summary.total}, reference PASS ${summary.referencePassed}/${summary.total}, corrupted fail-accuracy ${summary.corruptedFailedAccuracy}/${summary.total}, scope-violation fail-relevance ${summary.dirtyFailedRelevance}/${summary.total}`);
  console.log(`Calibration report: ${summaryPath}`);
  process.exit(allOk ? 0 : 1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(error); process.exit(1); });
}

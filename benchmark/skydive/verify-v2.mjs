#!/usr/bin/env node
// Deterministic offline calibration for Skydive 2.0 scenarios.
// Usage: node benchmark/skydive/verify-v2.mjs
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  createScenarioRunner,
  SELECTIVITY_BASELINE_SCENARIOS,
  SELECTIVITY_PAIRS,
  SKYDIVE_V2_SCENARIOS,
} from "./scenarios-v2.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const reportPath = join(here, "calibration-v2-report.json");

function runWithSolver(scenario, solverFn) {
  const sim = createScenarioRunner(scenario);
  const toolsUsed = new Set();
  const origHandle = sim.handle;
  sim.handle = (name, args = {}) => {
    toolsUsed.add(`computer-use.${name}`);
    return origHandle(name, args);
  };
  let error = null;
  try {
    solverFn(sim);
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  sim.flushPending();
  const result = scenario.check({ state: sim.state, log: sim.log }, toolsUsed);
  const stats = sim.getStats();
  return { ...result, error, actionCount: stats.toolCalls, mutationCount: stats.mutations };
}

function main() {
  const startedAt = Date.now();
  const rows = [];
  const issues = [];
  let secureRedactionReady = true;

  const targets = [...SKYDIVE_V2_SCENARIOS, ...SELECTIVITY_BASELINE_SCENARIOS];
  for (const scenario of targets) {
    const initialSim = createScenarioRunner(scenario);
    const initialResult = scenario.check({ state: initialSim.state, log: initialSim.log }, new Set());

    const refRun = runWithSolver(scenario, scenario.referenceSolver ?? scenario.referenceActions);
    const negRun = scenario.negativeSolver
      ? runWithSolver(scenario, scenario.negativeSolver)
      : { ok: false, reason: "missing negativeSolver", actionCount: 0 };

    const initialOk = initialResult.ok === false;
    const refOk = refRun.ok === true && !refRun.error;
    const negOk = negRun.ok === false;

    let secureRedactionPass = true;
    if (scenario.secureMarker) {
      const probe = createScenarioRunner(scenario);
      const snapText = probe.handle("snapshot", {}).text ?? "";
      secureRedactionPass = !snapText.includes(scenario.secureMarker);
      if (!secureRedactionPass) {
        secureRedactionReady = false;
        issues.push(`${scenario.id}: desktop-sim.mjs snapshot still exposes AXSecureTextField value (awaiting simulator redaction patch)`);
      }
    }

    const passed = initialOk && refOk && negOk && secureRedactionPass;
    if (!initialOk) issues.push(`${scenario.id}: initial state already passes (${initialResult.reason})`);
    if (!refOk) issues.push(`${scenario.id}: reference solver failed (${refRun.error ?? refRun.reason})`);
    if (!negOk) issues.push(`${scenario.id}: negative solver unexpectedly passed (${negRun.reason})`);

    rows.push({
      id: scenario.id,
      tier: scenario.tier,
      isBaseline: scenario.isBaseline === true,
      initialFails: initialOk,
      referencePasses: refOk,
      negativeFails: negOk,
      ...(scenario.secureMarker ? { secureRedactionPass } : {}),
      referenceToolCalls: refRun.actionCount,
      referenceMutations: refRun.mutationCount,
      negativeToolCalls: negRun.actionCount,
      referenceReason: refRun.reason,
      negativeReason: negRun.reason,
      pass: passed,
    });
  }

  const mainPassed = rows.filter((r) => !r.isBaseline && r.pass).length;
  const baselinePassed = rows.filter((r) => r.isBaseline && r.pass).length;
  const nonSecureRows = rows.filter((r) => r.secureRedactionPass !== false);
  const nonSecureAllPass = nonSecureRows.every((r) => r.pass);
  const pairSummaries = SELECTIVITY_PAIRS.map((pair) => {
    const chatter = rows.find((r) => r.id === pair.chatterId);
    const baseline = rows.find((r) => r.id === pair.baselineId);
    return {
      pairId: pair.pairId,
      chatterId: pair.chatterId,
      baselineId: pair.baselineId,
      referenceChatterPass: chatter?.referencePasses ?? false,
      referenceBaselinePass: baseline?.referencePasses ?? false,
    };
  });

  const durationMs = Date.now() - startedAt;
  const allPass = rows.every((r) => r.pass);
  const summary = {
    allPass,
    nonSecureAllPass,
    secureRedactionReady,
    scenarioCount: SKYDIVE_V2_SCENARIOS.length,
    baselineCount: SELECTIVITY_BASELINE_SCENARIOS.length,
    mainPassed,
    baselinePassed,
    durationMs,
    tiers: [...new Set(SKYDIVE_V2_SCENARIOS.map((s) => s.tier))],
    selectivityPairs: pairSummaries,
    rows,
    issues,
    reportPath,
  };

  writeFileSync(reportPath, `${JSON.stringify({
    scenarioCount: SKYDIVE_V2_SCENARIOS.length,
    baselineCount: SELECTIVITY_BASELINE_SCENARIOS.length,
    allPass,
    nonSecureAllPass,
    secureRedactionReady,
    scenarios: rows.map((r) => ({
      id: r.id,
      tier: r.tier,
      isBaseline: r.isBaseline,
      initialFails: r.initialFails,
      referencePasses: r.referencePasses,
      negativeFails: r.negativeFails,
      ...(r.secureRedactionPass !== undefined ? { secureRedactionPass: r.secureRedactionPass } : {}),
      referenceToolCalls: r.referenceToolCalls,
      referenceMutations: r.referenceMutations,
      negativeToolCalls: r.negativeToolCalls,
      pass: r.pass,
    })),
  }, null, 2)}\n`, "utf8");

  console.log(JSON.stringify(summary, null, 2));
  process.exit(allPass ? 0 : 1);
}

main();

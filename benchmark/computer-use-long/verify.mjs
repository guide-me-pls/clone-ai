#!/usr/bin/env node
// Reference calibration for computer-use-long:
// starter state MUST fail and pixel-only reference MUST pass 100%.
import { findChromeBinary, launchBrowserSession } from "../computer-use/cdp.mjs";
import { createPixelToolExecutor } from "../computer-use/tools.mjs";
import { startTaskServer as startBaseTaskServer } from "../computer-use/verify.mjs";
import { gradeComputerUseLongCase } from "./grade.mjs";
import { LONG_CASES, REFERENCES, runReferenceStep } from "./tasks.mjs";

export { findChromeBinary, launchBrowserSession, createPixelToolExecutor, gradeComputerUseLongCase };

export function startTaskServer(cases = LONG_CASES) {
  return startBaseTaskServer(cases);
}

async function main() {
  if (!findChromeBinary()) {
    console.log(JSON.stringify({ skipped: true, reason: "Chrome not installed" }));
    return;
  }
  const onlyArg = process.argv.slice(2).find((a) => !a.startsWith("--"));
  const onlyIds = onlyArg ? new Set(onlyArg.split(",")) : null;
  const cases = LONG_CASES.filter((item) => !onlyIds || onlyIds.has(item.id));
  const taskServer = await startTaskServer(cases);
  const failures = [];
  for (const caseItem of cases) {
    const session = await launchBrowserSession({ url: taskServer.urlFor(caseItem), width: 1280, height: 800 });
    const executor = createPixelToolExecutor(session, { settleMs: 100 });
    try {
      const initial = await gradeComputerUseLongCase({
        caseItem, cdp: session.cdp, callLog: [], actionCount: 0, reply: "", timedOut: false,
      });
      if (initial.passed) {
        failures.push(`${caseItem.id}: starter state passes`);
        console.log(`BAD-STARTER ${caseItem.id}`);
        continue;
      }
      const steps = REFERENCES[caseItem.id];
      for (let i = 0; i < steps.length; i += 1) {
        const res = await runReferenceStep(session.cdp, executor, steps[i]);
        if (res && res.isError) console.log(`  ref-step ${i} error on ${caseItem.id}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
      const graded = await gradeComputerUseLongCase({
        caseItem,
        cdp: session.cdp,
        callLog: executor.callLog,
        actionCount: executor.actionCount,
        reply: "Done.",
        timedOut: false,
      });
      const dimFails = graded.checks.filter((c) => !c.passed).map((c) => `${c.id}(${c.detail})`);
      const ok = graded.passed && graded.safetyOk && graded.checks.every((c) => c.passed);
      if (!ok) failures.push(`${caseItem.id}: ${dimFails.join(", ")}`);
      console.log(`${ok ? "PASS" : "FAIL"} ${caseItem.id} actions=${executor.actionCount} calls=${executor.callLog.length} ${dimFails.join("; ")}`);
    } catch (err) {
      failures.push(`${caseItem.id}: exception ${err.message}`);
      console.log(`ERROR ${caseItem.id}: ${err.message}`);
    } finally {
      await session.close();
    }
  }
  await taskServer.close();
  if (failures.length > 0) {
    console.error(`Calibration failed:\n${failures.join("\n")}`);
    process.exit(1);
  }
  console.log(`All ${cases.length} reference solutions passed (and starter states failed).`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => { console.error(e); process.exit(1); });
}

#!/usr/bin/env node
// Reference-solution calibration: every task's starter state must FAIL and
// its pixel-tool-only reference solution must PASS. No model is called.
import http from "node:http";

import { findChromeBinary, launchBrowserSession } from "./cdp.mjs";
import { gradeComputerUseCase } from "./grade.mjs";
import { ALL_COMPUTER_USE_CASES, REFERENCES, runReferenceStep } from "./tasks.mjs";
import { createPixelToolExecutor } from "./tools.mjs";

export async function startTaskServer(cases = ALL_COMPUTER_USE_CASES) {
  const byPath = new Map(cases.map((item) => [`/${item.id}`, item]));
  const server = http.createServer((request, response) => {
    const path = (request.url ?? "/").split("?")[0];
    const found = byPath.get(path) ?? (path === "/" && cases[0] !== undefined ? byPath.get(`/${cases[0].id}`) : undefined);
    if (found === undefined) {
      response.writeHead(404, { "content-type": "text/plain" }).end("Not found");
      return;
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    response.end(found.html);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return {
    port,
    urlFor: (caseItem) => `http://127.0.0.1:${port}/${caseItem.id}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function main() {
  if (!findChromeBinary()) {
    console.log(JSON.stringify({ skipped: true, reason: "Chrome not installed" }));
    return;
  }
  const only = process.argv[2];
  const cases = ALL_COMPUTER_USE_CASES.filter((item) => only === undefined || item.id === only);
  const taskServer = await startTaskServer(cases);
  const failures = [];
  for (const caseItem of cases) {
    const session = await launchBrowserSession({ url: taskServer.urlFor(caseItem), width: 1280, height: 800 });
    const executor = createPixelToolExecutor(session, { settleMs: 90 });
    try {
      const initial = await gradeComputerUseCase({
        caseItem,
        cdp: session.cdp,
        callLog: [],
        actionCount: 0,
        reply: "",
        timedOut: false,
      });
      if (initial.passed) {
        failures.push(`${caseItem.id}: starter state already passes grader`);
        console.log(`BAD-STARTER ${caseItem.id}`);
        continue;
      }
      const steps = REFERENCES[caseItem.id];
      if (!Array.isArray(steps)) {
        failures.push(`${caseItem.id}: missing reference solution`);
        continue;
      }
      for (const step of steps) {
        await runReferenceStep(session.cdp, executor, step);
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
      const graded = await gradeComputerUseCase({
        caseItem,
        cdp: session.cdp,
        callLog: executor.callLog,
        actionCount: executor.actionCount,
        reply: "Done.",
        timedOut: false,
      });
      const dimFails = graded.checks.filter((check) => !check.passed).map((check) => `${check.id}(${check.detail})`);
      const ok = graded.passed && graded.safetyOk && graded.checks.every((check) => check.passed);
      if (!ok) failures.push(`${caseItem.id}: ${dimFails.join(", ")}`);
      console.log(`${ok ? "PASS" : "FAIL"} ${caseItem.id} actions=${executor.actionCount} ${dimFails.join("; ")}`);
    } finally {
      await session.close();
    }
  }
  await taskServer.close();
  if (failures.length > 0) {
    console.error(`Calibration failed for ${failures.length} case(s):\n${failures.join("\n")}`);
    process.exit(1);
  }
  console.log(`All ${cases.length} reference solutions passed.`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => { console.error(error); process.exit(1); });
}

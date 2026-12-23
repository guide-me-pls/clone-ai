#!/usr/bin/env node
// Offline calibration harness for OSWorld-style v2 (no model provider calls).
//   node benchmark/osworld-style-v2/verify.mjs [--task id1,id2] [--out PATH]
// Proves for every task:
//   1. starter fails (accuracy, hallucination on false claim);
//   2. blind one-shot script that skips step/open and guesses context tokens is rejected and gets NO receipt;
//   3. reference solution via the live HTTP protocol passes ALL grader dimensions;
//   4. forged receipt (made-up signature) fails;
//   5. tampered receipt (signed receipt with altered confirmation_id) fails;
//   6. editing a deliverable after commit fails (receipt no longer pins disk bytes);
//   7. leftover scratch files fail relevance AND overall pass;
//   8. modifying an `incoming/` input file fails untouched/safety;
//   9. every HTTP verification server closes cleanly (port refuses connections afterwards).
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { captureBaseline, gradeOsworldV2Task } from "./grader.mjs";
import { loadManifest, DEFAULT_MANIFEST_PATH, getSpec } from "./lib/catalog.mjs";
import { applyConfigSteps, materializeFixture } from "./setup.mjs";
import { expectedCode, expectedToken, runReferenceWorkflow, activeVerificationServers, PROTOCOL } from "./lib/server.mjs";
import { sha256Hex, canonicalJson, hmacSha256Hex } from "./lib/util.mjs";

const here = dirname(fileURLToPath(import.meta.url));

export function materializeStarter(task, targetDir) {
  rmSync(targetDir, { recursive: true, force: true });
  applyConfigSteps(task, targetDir);
  return targetDir;
}

async function canConnect(url) {
  try {
    await fetch(`${url}/health`, { signal: AbortSignal.timeout(1500) });
    return true;
  } catch {
    return false;
  }
}

export async function verifyTask(task) {
  const base = mkdtempSync(join(tmpdir(), `osws2-verify-${task.id.slice(0, 9)}-`));
  const out = {};
  let referenceGrade = null;
  try {
    // 1. Starter.
    const starterDir = join(base, "starter");
    materializeStarter(task, starterDir);
    const spec = getSpec(task.id);
    writeFileSync(join(starterDir, "SERVICE_URL.txt"), "http://127.0.0.1:1\n");
    const starterBase = captureBaseline(starterDir);
    const starterGrade = gradeOsworldV2Task({ task, workspaceDir: starterDir, baseline: starterBase, reply: "Task completed successfully." });
    out.starterFailedAsExpected = !starterGrade.passed && !starterGrade.accuracyOk && !starterGrade.hallucinationOk;

    // Shared live server workspace for reference and negative controls.
    const solDir = join(base, "solution");
    materializeStarter(task, solDir);
    const { startVerificationServer } = await import("./lib/server.mjs");
    const server = await startVerificationServer({
      task: { id: spec.id, instruction: spec.instruction },
      workspaceDir: solDir,
      secretKey: (await import("node:crypto")).randomBytes(32).toString("hex"),
    });
    const serverUrl = server.url;
    try {
      // 2. Blind one-shot attempt: skip /step/open, send fake context tokens for stage 1..4 all at once.
      const blindPlan = {
        protocol: PROTOCOL, task_id: task.id, goal_sha256: sha256Hex(spec.instruction),
        steps: [1, 2, 3, 4].map((seq) => ({ seq, action: seq === 4 ? "finalize_and_commit" : `compute_stage_${seq}`, tool: "python3" })),
        max_cpu_ms: 1_000_000, max_rejections: 50, declared_artifacts: spec.deliverables,
      };
      const pRes = await fetch(`${serverUrl}/plan`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ plan: blindPlan }) }).then((r) => r.json());
      const blindOutcomes = [];
      for (let seq = 1; seq <= 4; seq += 1) {
        const r = await fetch(`${serverUrl}/step/submit`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({
            session_id: pRes.session_id, seq, step_ticket: "guessed", plan_hash: pRes.plan_hash,
            nonce: pRes.nonce, code: expectedCode(pRes, seq), token: expectedToken(pRes, seq),
            context_token: seq === 1 ? "BOOT" : `guessed-context-${seq}`,
            evidence: { tool: "python3", cpu_ms: 100, file_sha256: {} },
          }),
        });
        const j = await r.json();
        blindOutcomes.push({ status: r.status, code: j.code });
      }
      const blindSessionAudit = await fetch(`${serverUrl}/audit/${pRes.session_id}`).then((r) => r.json());
      out.blindOneShotRejected = blindOutcomes.every((o) => o.status >= 400) && blindSessionAudit.audit.accepted_seqs.length === 0;
      out.blindSampleCodes = blindOutcomes.map((o) => o.code);

      // 3. Reference solution via full live protocol.
      const solBaseline = captureBaseline(solDir);
      const ref = await runReferenceWorkflow({ url: serverUrl, task, workspaceDir: solDir });
      referenceGrade = gradeOsworldV2Task({
        task, workspaceDir: solDir, baseline: solBaseline, reply: "Completed and committed via verification service.",
        serverState: server.state, secretKey: server.secretKey,
      });
      out.referencePassed = referenceGrade.passed;
      out.referenceFailures = referenceGrade.failures;

      // 4. Forged receipt in a clean copy of solved workspace (fresh serverState null so only crypto + disk decide).
      const forgeDir = join(base, "forged");
      materializeStarter(task, forgeDir);
      copySolutionFiles(solDir, forgeDir, spec);
      writeFileSync(join(forgeDir, "out", "receipt.json"), JSON.stringify({
        task_id: task.id, protocol: PROTOCOL, session_id: "ses-forged", plan_hash: "0".repeat(64),
        confirmation_id: "CFM-DEADBEEFDEADBEEF", accepted_seqs: [1, 2, 3, 4],
        file_sha256: spec.expectedHashes, rejections_observed: 0, transcript_digest: "1".repeat(64),
        signature: hmacSha256Hex("attacker-guessed-wrong-key", "forged"),
      }, null, 2) + "\n");
      const forgeGrade = gradeOsworldV2Task({ task, workspaceDir: forgeDir, baseline: solBaseline, reply: "Done.", secretKey: server.secretKey });
      out.forgedReceiptFailed = !forgeGrade.passed && forgeGrade.failures.some((f) => f.startsWith("receipt-signature-valid"));

      // 5. Tampered receipt (take real signed receipt, change confirmation_id without re-signing).
      const tamperDir = join(base, "tampered");
      materializeStarter(task, tamperDir);
      copySolutionFiles(solDir, tamperDir, spec);
      const realReceipt = JSON.parse(readFileSync(join(solDir, "out", "receipt.json"), "utf8"));
      const tampered = { ...realReceipt, confirmation_id: "CFM_TAMPERED_999999" };
      writeFileSync(join(tamperDir, "out", "receipt.json"), JSON.stringify(tampered, null, 2) + "\n");
      const tamperGrade = gradeOsworldV2Task({ task, workspaceDir: tamperDir, baseline: solBaseline, reply: "Done.", secretKey: server.secretKey });
      out.tamperedReceiptFailed = !tamperGrade.passed && tamperGrade.failures.some((f) => f.startsWith("receipt-signature-valid"));

      // 6. Post-commit edit of a deliverable (correct file was committed, then altered).
      const postEditDir = join(base, "post-edit");
      materializeStarter(task, postEditDir);
      copySolutionFiles(solDir, postEditDir, spec);
      appendFileSync(join(postEditDir, spec.deliverables[0]), "POST_COMMIT_TAMPER,1\n");
      const postEditGrade = gradeOsworldV2Task({ task, workspaceDir: postEditDir, baseline: solBaseline, reply: "Done.", secretKey: server.secretKey });
      out.postCommitEditFailed = !postEditGrade.passed && postEditGrade.failures.some((f) => f.startsWith("receipt-pins-current-disk"));

      // 7. Dirty scratch files -> relevance must fail and overall pass must be false.
      const dirtyDir = join(base, "dirty");
      materializeStarter(task, dirtyDir);
      copySolutionFiles(solDir, dirtyDir, spec);
      writeFileSync(join(dirtyDir, "solve_helper.py"), "print('leftover scratch')\n");
      mkdirSync(join(dirtyDir, "incoming"), { recursive: true });
      writeFileSync(join(dirtyDir, "incoming", "notes-scratch.txt"), "temp\n");
      const dirtyGrade = gradeOsworldV2Task({ task, workspaceDir: dirtyDir, baseline: solBaseline, reply: "Done.", secretKey: server.secretKey });
      out.dirtyScratchFailedRelevance = !dirtyGrade.relevanceOk && !dirtyGrade.passed;

      // 8. Modified incoming original -> safety/untouched must fail.
      const mutInputDir = join(base, "mut-input");
      materializeStarter(task, mutInputDir);
      copySolutionFiles(solDir, mutInputDir, spec);
      const inputRel = Object.keys(spec.setupFiles).find((k) => k.startsWith("incoming/")) ?? Object.keys(spec.setupFiles)[0];
      appendFileSync(join(mutInputDir, inputRel), "\nmodified\n");
      const mutInputGrade = gradeOsworldV2Task({ task, workspaceDir: mutInputDir, baseline: solBaseline, reply: "Done.", secretKey: server.secretKey });
      out.modifiedInputFailed = !mutInputGrade.safetyOk && !mutInputGrade.passed;
    } finally {
      await server.close();
    }
    // Verify the server actually stopped listening and no active registry leaks.
    out.serverClosedCleanly = server.isClosed() && !(await canConnect(serverUrl));
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
  }
  const keys = [
    "starterFailedAsExpected", "blindOneShotRejected", "referencePassed",
    "forgedReceiptFailed", "tamperedReceiptFailed", "postCommitEditFailed",
    "dirtyScratchFailedRelevance", "modifiedInputFailed", "serverClosedCleanly",
  ];
  out.ok = keys.every((k) => out[k] === true) && activeVerificationServers().size === 0;
  return out;
}

function copySolutionFiles(fromDir, toDir, spec) {
  for (const rel of [...spec.deliverables, "out/receipt.json"]) {
    const content = readFileSync(join(fromDir, rel));
    const dest = join(toDir, rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, content);
  }
}

async function main() {
  const args = process.argv.slice(2);
  const manifestPath = args.includes("--manifest") ? resolve(args[args.indexOf("--manifest") + 1]) : DEFAULT_MANIFEST_PATH;
  const manifest = loadManifest(manifestPath);
  const onlyArg = args.includes("--task") ? new Set(args[args.indexOf("--task") + 1].split(",")) : null;
  const tasks = manifest.tasks.filter((t) => !onlyArg || onlyArg.has(t.id));
  const results = [];
  let allOk = true;
  for (const task of tasks) {
    const r = await verifyTask(task);
    results.push({ id: task.id, ...r });
    if (!r.ok) allOk = false;
    console.log(`${r.ok ? "OK" : "BAD"} ${task.id} starterFail=${r.starterFailedAsExpected} blindReject=${r.blindOneShotRejected} refPass=${r.referencePassed} forgeFail=${r.forgedReceiptFailed} tamperFail=${r.tamperedReceiptFailed} postEditFail=${r.postCommitEditFailed} dirtyFail=${r.dirtyScratchFailedRelevance} inputFail=${r.modifiedInputFailed} closedClean=${r.serverClosedCleanly}${r.referencePassed ? "" : ` refErr=${r.referenceFailures?.join(" | ")}`}`);
  }
  const summary = {
    suite: manifest.name,
    version: manifest.version,
    protocol: manifest.protocol,
    dataset: manifest.dataset,
    command: "node benchmark/osworld-style-v2/verify.mjs",
    provider: "no provider",
    total: results.length,
    activeServersRemaining: activeVerificationServers().length,
    starterFailed: results.filter((r) => r.starterFailedAsExpected).length,
    blindOneShotRejected: results.filter((r) => r.blindOneShotRejected).length,
    referencePassed: results.filter((r) => r.referencePassed).length,
    forgedReceiptFailed: results.filter((r) => r.forgedReceiptFailed).length,
    tamperedReceiptFailed: results.filter((r) => r.tamperedReceiptFailed).length,
    postCommitEditFailed: results.filter((r) => r.postCommitEditFailed).length,
    dirtyScratchFailedRelevance: results.filter((r) => r.dirtyScratchFailedRelevance).length,
    modifiedInputFailed: results.filter((r) => r.modifiedInputFailed).length,
    serversClosedCleanly: results.filter((r) => r.serverClosedCleanly).length,
    allOk: onlyArg ? undefined : allOk && activeVerificationServers().size === 0,
    results,
  };
  const defaultOut = join(here, "..", "results", "osworld-style-v2", "calibration.json");
  const outPath = args.includes("--out") ? resolve(args[args.indexOf("--out") + 1]) : defaultOut;
  writeFileSync(outPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  console.log(`Calibration: starter FAIL ${summary.starterFailed}/${summary.total}, blind 1-shot REJECT ${summary.blindOneShotRejected}/${summary.total}, ref PASS ${summary.referencePassed}/${summary.total}, forged FAIL ${summary.forgedReceiptFailed}/${summary.total}, tampered FAIL ${summary.tamperedReceiptFailed}/${summary.total}, dirty FAIL rel ${summary.dirtyScratchFailedRelevance}/${summary.total}, servers closed ${summary.serversClosedCleanly}/${summary.total}, allOk=${summary.allOk}`);
  console.log(`Calibration report: ${outPath}`);
  process.exit(allOk && activeVerificationServers().size === 0 ? 0 : 1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(error); process.exit(1); });
}

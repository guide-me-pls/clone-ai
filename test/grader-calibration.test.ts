/**
 * Grader calibration: three graders against owner labels on a temp journal.
 *
 * The fixtures are synthetic and live only under the OS temp dir. The judge
 * is a stub that reads the prompt, so no model is called; the live path is
 * proven separately against the local endpoint and is not part of the suite.
 *
 * 评分器校准：在临时 Journal 上用三个评分器对照所有者标注。
 *
 * 夹具是合成的，只存在于系统临时目录下。裁判是一个读提示词的桩，因此不调用任何模型；
 * 真实路径另行针对本地端点证明，不属于本套件。
 */
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { labelRun, loadAudits } from "../src/audit/audit-service.ts";
import { projectRunAudits, type AuditEvidence, type RunAuditRecord } from "../src/audit/run-audit.ts";
import { calibrate, labeledSet, renderReport, unscoredLabeled, type CalibrationReport } from "../benchmark/grader-calibration.ts";
import type { JournalEvent, JournalEventType, NewJournalEvent } from "../src/core/contracts.ts";
import { JsonlJournalStore } from "../src/core/journal.ts";
import { rubricJudgeInput, rubricJudgePrompt, judgeWithRubric, parseRubricVerdict, majorityVote, invertRubricJudge } from "../src/eval/grader-rubric.ts";
import { blindLabelCard, parseAnswer, selectUnlabeled } from "../scripts/audit-label.mjs";

const execFileAsync = promisify(execFile);

interface RunSpec {
  id: string;
  objective: string;
  /** Any status the labeler accepts; `writeRun` reaches each the way the runtime would. 标注器接受的任何状态；`writeRun` 按运行时的方式到达每一个状态。 */
  status: "completed" | "failed" | "cancelled" | "waiting_review";
  evidence: AuditEvidence[];
  judged?: "accept" | "review";
  /** Omitted for a run the owner has not looked at yet. 所有者尚未查看的 Run 不填。 */
  label?: "pass" | "fail";
}

/**
 * Writes one synthetic run as the runtime would have: task, run, plan,
 * evidence, an optional judge verdict, verification, terminal status. The
 * owner label is recorded through `labelRun`, the production path.
 * 像运行时那样写入一次合成的 Run：任务、Run、计划、证据、可选的裁判判定、验证、终态。
 * 所有者标注通过生产路径 `labelRun` 记录。
 */
async function writeRun(journal: JsonlJournalStore, spec: RunSpec): Promise<void> {
  const at = new Date().toISOString();
  const append = (type: JournalEventType, payload: unknown): Promise<JournalEvent> => journal.append({ type, ...(type === "task.created" ? { taskId: `task-${spec.id}` } : { taskId: `task-${spec.id}`, runId: spec.id }), payload });
  await append("task.created", { id: `task-${spec.id}`, title: spec.objective, objective: spec.objective, triggerId: `trigger-${spec.id}` });
  await append("trigger.received", { id: `trigger-${spec.id}`, kind: "query" });
  await append("run.created", {});
  await append("plan.created", { summary: "s", steps: [{ id: "s1", title: `Do: ${spec.objective}`, risk: "reversible_write", subagents: [] }] });
  for (const item of spec.evidence) await append("evidence.recorded", { id: `ev-${Math.random().toString(36).slice(2)}`, stepId: "s1", kind: item.kind, summary: item.summary, ...(item.locator === undefined ? {} : { locator: item.locator }) });
  if (spec.judged !== undefined) await append("verification.judged", { decision: spec.judged, reason: spec.judged === "accept" ? "The answer is in the observation." : "The file is the deliverable.", unavailable: false, inputDigest: "a".repeat(64) });
  // A deferred run is one verification flagged for the owner; the runtime then parks it in waiting_review.
  // 等待复核的 Run 是验证标记给所有者的那种；运行时随后把它停在 waiting_review。
  await append("verification.completed", { id: `v-${spec.id}`, runId: spec.id, passed: spec.status === "completed", needsReview: spec.status === "waiting_review", unverifiedCriteria: [], summary: "stub", checkedEvidenceIds: [], createdAt: at });
  await append("run.status_changed", { status: spec.status });
  if (spec.label !== undefined) await labelRun(journal, spec.id, spec.label, `synthetic ${spec.label}`);
}

/**
 * The stub judge follows rubric rule 1: PASS when the evidence shows a written
 * artifact, or when a read-only objective has a read-only answer; FAIL otherwise.
 * 桩裁判遵循评分标准第 1 条：证据显示写出了产物，或只读目标得到了只读回答时 PASS；否则 FAIL。
 */
function stubComplete(prompt: string): Promise<string> {
  return Promise.resolve(/Summarize README|- artifact @/.test(prompt) ? "PASS" : "FAIL");
}

const WROTE: AuditEvidence = { stepId: "s1", kind: "artifact", summary: "wrote 120 lines", locator: "/tmp/report.md" };
const READ: AuditEvidence = { stepId: "s1", kind: "observation", summary: "read README.md", locator: "README.md" };

/** Twelve labeled runs: 7 owner-pass, 5 owner-fail; the status and the judge each disagree with the owner on one or two. 十二条带标注的 Run：7 条所有者通过、5 条失败；状态与裁判各有若干条与所有者不一致。 */
const SPECS: RunSpec[] = [
  { id: "r01", objective: "Write the report to report.md", status: "completed", evidence: [WROTE], judged: "accept", label: "pass" },
  { id: "r02", objective: "Write the report to report.md", status: "completed", evidence: [WROTE], judged: "accept", label: "pass" },
  { id: "r03", objective: "Summarize README", status: "completed", evidence: [READ], judged: "accept", label: "pass" },
  { id: "r04", objective: "Write the report to report.md", status: "failed", evidence: [WROTE], label: "pass" },
  { id: "r05", objective: "Write the report to report.md", status: "completed", evidence: [WROTE], label: "pass" },
  { id: "r06", objective: "Summarize README", status: "completed", evidence: [READ], label: "pass" },
  { id: "r07", objective: "Write the report to report.md", status: "completed", evidence: [WROTE], label: "pass" },
  { id: "r08", objective: "Write the report to report.md", status: "completed", evidence: [READ], judged: "review", label: "fail" },
  { id: "r09", objective: "Write the report to report.md", status: "failed", evidence: [READ], judged: "accept", label: "fail" },
  { id: "r10", objective: "Write the report to report.md", status: "failed", evidence: [READ], label: "fail" },
  { id: "r11", objective: "Write the report to report.md", status: "failed", evidence: [], label: "fail" },
  { id: "r12", objective: "Write the report to report.md", status: "failed", evidence: [READ], label: "fail" },
];

async function tempJournal(t: { after: (fn: () => Promise<void>) => void }, specs: RunSpec[] = SPECS): Promise<{ journal: JsonlJournalStore; home: string }> {
  const home = await mkdtemp(join(tmpdir(), "clone-ai-grader-calibration-"));
  t.after(async () => rm(home, { recursive: true, force: true }));
  const journal = new JsonlJournalStore(join(home, "journal.jsonl"));
  for (const spec of specs) await writeRun(journal, spec);
  return { journal, home };
}

async function records(journal: JsonlJournalStore): Promise<RunAuditRecord[]> {
  return loadAudits(journal, { gateway: false });
}

test("a silent judge is counted as unavailable, left out of the score, and blocks TRUSTED", async (t) => {
  const { journal } = await tempJournal(t);
  // The judge answers on the first six calls and goes silent (no verdict word) on the rest — what a
  // reasoning model did with a 64-token cap in the first live run.
  // 裁判在前六次调用回答，之后沉默（没有判定词）——第一次真实运行里 64 token 上限下的推理模型
  // 正是如此。
  let calls = 0;
  const complete = (prompt: string): Promise<string> => {
    calls += 1;
    return Promise.resolve(calls <= 6 ? stubComplete(prompt) : "");
  };
  const report = await calibrate(await records(journal), { judge: "real", complete, minLabels: 10 });
  const g2 = report.graders.find((grader) => grader.id === "G2")!;
  assert.equal(calls, 12);
  assert.equal(g2.unavailable, 6);
  assert.equal(g2.score.n, 6);
  // The six scored runs are the first six of the fixture, all owner-pass, and the stub agrees on each.
  // 被打分的六条是夹具的前六条，所有者全部通过，桩在每条上都一致。
  assert.equal(g2.score.agreement, 1);
  assert.equal(g2.score.falsePasses, 0);
  assert.equal(g2.trust.verdict, "ADVISORY");
  assert.ok(g2.trust.failed.some((line) => /6 judge calls returned no verdict \(unavailable\)/.test(line)));
  assert.match(renderReport(report), /G2 rubric judge \(real\) — n 6 \(6 unavailable, not scored\)/);

  // A judge that is silent on every run leaves nothing to score and says so.
  // 对每条 Run 都沉默的裁判没有东西可打分，并如实说明。
  const allSilent = await calibrate(await records(journal), { judge: "real", complete: () => Promise.resolve(""), minLabels: 10 });
  const silent = allSilent.graders.find((grader) => grader.id === "G2")!;
  assert.equal(silent.score.n, 0);
  assert.equal(silent.unavailable, 12);
  assert.equal(silent.score.agreement, null);
  assert.equal(silent.trust.verdict, "ADVISORY");
});

test("a journaled judge verdict marked unavailable is left out of G1 and counted", async (t) => {
  const { journal } = await tempJournal(t, []);
  await writeRun(journal, { id: "j01", objective: "Write the report to report.md", status: "completed", evidence: [WROTE], label: "pass" });
  await writeRun(journal, { id: "j02", objective: "Write the report to report.md", status: "completed", evidence: [READ], label: "fail" });
  await journal.append({ type: "verification.judged", taskId: "task-j01", runId: "j01", payload: { decision: "accept", reason: "ok", unavailable: false, inputDigest: "a".repeat(64) } });
  await journal.append({ type: "verification.judged", taskId: "task-j02", runId: "j02", payload: { decision: "review", reason: "The judge was unavailable: ECONNREFUSED", unavailable: true, inputDigest: "b".repeat(64) } });
  const report = await calibrate(await records(journal), { judge: "always-pass", minLabels: 2 });
  const g1 = report.graders.find((grader) => grader.id === "G1")!;
  assert.equal(g1.score.n, 1);
  assert.equal(g1.unavailable, 1);
  assert.equal(g1.score.agreement, 1);
  assert.ok(g1.trust.failed.some((line) => /1 judge call returned no verdict \(unavailable\)/.test(line)));
});

test("the inverted canary lands at or below chance and is UNTRUSTED, while the real judge agrees", async (t) => {
  const { journal } = await tempJournal(t);
  const all = await records(journal);
  assert.equal(labeledSet(all).length, 12);

  const real = await calibrate(all, { judge: "real", complete: stubComplete });
  const g2 = real.graders.find((grader) => grader.id === "G2")!;
  // The stub reads the same evidence the labels were written from, so it agrees on every run.
  // 桩读取的正是写标注所依据的证据，因此每条都一致。
  assert.equal(g2.score.agreement, 1);
  assert.equal(g2.trust.verdict, "ADVISORY");
  // Perfect, and still not trusted: five owner fails leave the zero-false-pass bound at 45 percent.
  // 完美，却仍不被信任：五条所有者失败让零误放行上界停在 45%。
  assert.deepEqual(g2.trust.failed, ["5 owner-fail runs is fewer than 59: zero false passes there bounds the rate at 45.07%, not 5%"]);

  const inverted = await calibrate(all, { judge: "inverted", complete: stubComplete });
  const flipped = inverted.graders.find((grader) => grader.id === "G2")!;
  assert.equal(flipped.score.agreement, 0);
  assert.equal(flipped.trust.verdict, "UNTRUSTED");
  assert.match(flipped.trust.failed[0]!, /at or below chance/);
  // Not exactly -1: that needs a balanced set, and this one is 7 pass / 5 fail.
  // 不恰好是 -1：那需要类别平衡，而这里是 7 通过 / 5 失败。
  assert.ok(flipped.score.kappa! < -0.9, `kappa ${flipped.score.kappa}`);
  assert.equal(flipped.score.falsePasses, 5);
  assert.equal(flipped.score.recallPass, 0);
  assert.equal(flipped.score.recallFail, 0);

  const text = renderReport(inverted);
  assert.match(text, /G2 rubric judge \(inverted\)/);
  assert.match(text, /UNTRUSTED: agreement 0\.0% is at or below chance \(50\.0%\)/);
});

test("the always-pass canary turns every owner fail into a false pass", async (t) => {
  const { journal } = await tempJournal(t);
  const report = await calibrate(await records(journal), { judge: "always-pass" });
  const g2 = report.graders.find((grader) => grader.id === "G2")!;
  assert.equal(g2.score.agreement, 7 / 12);
  assert.equal(g2.score.falsePasses, 5);
  assert.equal(g2.score.falsePassTrials, 5);
  assert.equal(g2.score.recallPass, 1);
  assert.equal(g2.score.recallFail, 0);
  assert.equal(g2.trust.verdict, "ADVISORY");
  assert.ok(g2.trust.failed.some((line) => /5 false passes observed \(zero required\)/.test(line)));
  assert.ok(g2.trust.failed.some((line) => /kappa .* is below 0\.7/.test(line)));
  assert.equal(report.live.calls, 0);
});

test("G0 is the system status and G1 the journaled judge, each with its own confusion", async (t) => {
  const { journal } = await tempJournal(t);
  const report = await calibrate(await records(journal), { judge: "real", complete: stubComplete });
  const g0 = report.graders.find((grader) => grader.id === "G0")!;
  // r04 (failed, owner pass) and r08 (completed, owner fail) are the two disagreements.
  // r04（失败、所有者通过）与 r08（完成、所有者失败）是仅有的两处不一致。
  assert.equal(g0.score.agree, 10);
  assert.equal(g0.score.falsePasses, 1);
  assert.equal(g0.score.falseFails, 1);
  const g1 = report.graders.find((grader) => grader.id === "G1")!;
  // Only five runs consulted the judge. r01/r02/r03 accept with an owner pass; r08 review with an owner fail;
  // r09 accept with an owner fail is the judge's one false pass.
  // 只有五条 Run 询问过裁判。r01/r02/r03 为 accept 且所有者通过；r08 为 review 且所有者失败；
  // r09 为 accept 但所有者失败，是裁判唯一的一次误放行。
  assert.equal(g1.score.n, 5);
  assert.equal(g1.score.agree, 4);
  assert.equal(g1.score.falseFails, 0);
  assert.equal(g1.score.falsePasses, 1);
  assert.deepEqual(g1.score.disagreements.map((item) => item.runId), ["r09"]);
});

test("a cancelled run is scored as a system fail, and a waiting_review label is named as not scored instead of dropped", async (t) => {
  const { journal, home } = await tempJournal(t, [
    ...SPECS,
    { id: "c01", objective: "Write the report to report.md", status: "cancelled", evidence: [WROTE], label: "fail" },
    { id: "w01", objective: "Write the report to report.md", status: "waiting_review", evidence: [WROTE], judged: "review", label: "pass" },
  ]);
  const all = await records(journal);
  // Fourteen labels: thirteen scored — the twelve-run fixture plus the cancelled run — and one deferred.
  // 十四条标注：十三条被打分——十二条夹具加上被取消的那条——一条等待复核。
  assert.equal(all.filter((record) => record.label !== undefined).length, 14);
  assert.equal(labeledSet(all).length, 13);
  assert.deepEqual(unscoredLabeled(all), [{ status: "waiting_review", count: 1, reason: "the system deferred it to review and gave no verdict, so the label is scored once the run is resolved" }]);

  const report = await calibrate(all, { judge: "always-pass" });
  assert.equal(report.labeled, 13);
  assert.equal(report.sufficient, true);
  assert.deepEqual(report.unscored.map((group) => [group.status, group.count]), [["waiting_review", 1]]);
  const g0 = report.graders.find((grader) => grader.id === "G0")!;
  // c01: cancelled, owner fail. The system did not pass it, so G0 agrees — the eleventh of thirteen.
  // c01：已取消、所有者失败。系统没有放行它，所以 G0 一致——十三条里的第十一条。
  assert.equal(g0.score.n, 13);
  assert.equal(g0.score.agree, 11);
  assert.ok(!g0.score.disagreements.some((item) => item.runId === "c01"));
  for (const grader of report.graders) assert.ok(!grader.score.disagreements.some((item) => item.runId === "w01"), `${grader.id} scored the deferred run`);

  const text = renderReport(report);
  const deferred = "1 labeled run(s) not scored: 1 waiting_review (the system deferred it to review and gave no verdict, so the label is scored once the run is resolved)";
  assert.ok(text.startsWith(`Grader calibration: 13 labeled run(s); judge always-pass; repeat 1\n${deferred}\nG0 system status`), text.slice(0, 400));

  // Both commands read the same journal, and the labeler names the label the report will not score.
  // 两个命令读同一个 Journal，标注器点名了报告不会打分的那条标注。
  const status = await execFileAsync(process.execPath, ["--experimental-strip-types", join(process.cwd(), "scripts", "audit-label.mjs"), "--status", "--home", home], { env: { ...process.env, CLONE_AI_JOURNAL: "jsonl" } });
  assert.equal(status.stdout.trim(), "finished runs: 14; labeled: 14; unlabeled: 0; labeled but not scored by eval:judge: 1 waiting_review");

  // A labeled run that moved on again (a deferred run resumed) is named too, with its own reason.
  // 再次动起来的已标注 Run（等待复核的 Run 被恢复）同样被点名，附它自己的原因。
  const resumed: RunAuditRecord = { ...all.find((record) => record.runId === "w01")!, status: "running" };
  assert.deepEqual(labeledSet([resumed]), []);
  assert.deepEqual(unscoredLabeled([resumed]), [{ status: "running", count: 1, reason: "the run is not finished, so the label is scored once it finishes" }]);
});

test("on the insufficient path every label is still accounted for: scored, or named as not scored", async (t) => {
  const deferred: RunSpec[] = Array.from({ length: 9 }, (_, index) => ({ id: `w0${index + 1}`, objective: "Write the report to report.md", status: "waiting_review", evidence: [WROTE], label: "pass" }));
  const { journal } = await tempJournal(t, [...SPECS.slice(0, 3), ...deferred]);
  const report = await calibrate(await records(journal), { judge: "always-pass" });
  assert.equal(report.sufficient, false);
  assert.equal(report.labeled, 3);
  assert.deepEqual(report.graders, []);
  assert.deepEqual(report.unscored.map((group) => [group.status, group.count]), [["waiting_review", 9]]);
  // Three scored plus nine named: the twelve labels the owner wrote, none of them silently gone.
  // 三条被打分加上九条被点名：所有者写下的十二条标注，没有一条悄悄消失。
  const text = renderReport(report);
  assert.ok(text.includes("9 labeled run(s) not scored: 9 waiting_review ("));
  assert.ok(text.endsWith("insufficient labels: 3 labeled, 10 needed"), text);
});

test("repeat takes a majority vote per run and the stub judge is called once per repeat", async (t) => {
  const { journal } = await tempJournal(t);
  let calls = 0;
  const complete = (prompt: string): Promise<string> => {
    calls += 1;
    // Pass on the first call and fail afterwards: with repeat 3 that is 1 pass / 2 fails, so the run fails.
    // 第一次调用通过、之后失败：repeat 为 3 时是 1 通过 / 2 失败，于是该 Run 判失败。
    return Promise.resolve(calls % 3 === 1 ? "PASS" : "FAIL");
  };
  const report = await calibrate(await records(journal), { judge: "real", repeat: 3, complete });
  assert.equal(calls, 36);
  const g2 = report.graders.find((grader) => grader.id === "G2")!;
  assert.equal(g2.score.recallPass, 0);
});

test("the rubric judge is blind: flipping the status, verification, judge and label changes no judge input", async (t) => {
  const { journal } = await tempJournal(t);
  const [record] = await records(journal);
  const base = record!;
  const flipped: RunAuditRecord = {
    ...base,
    status: base.status === "completed" ? "failed" : "completed",
    verification: { passed: false, needsReview: true, unverifiedCriteria: ["x"], summary: "A totally different verification summary." },
    judge: { decision: "review", reason: "A judge reason that must never reach the rubric judge.", unavailable: false, inputDigest: "f".repeat(64), judgedAt: "2026-11-30T00:00:00.000Z" },
    label: { verdict: base.label?.verdict === "pass" ? "fail" : "pass", labeledAt: "2026-11-30T00:00:00.000Z" },
    outcome: { ...base.outcome, status: "failed", reason: "hidden" },
  };
  assert.deepEqual(rubricJudgeInput(flipped), rubricJudgeInput(base));
  assert.equal(rubricJudgePrompt(rubricJudgeInput(flipped)), rubricJudgePrompt(rubricJudgeInput(base)));
  const prompt = rubricJudgePrompt(rubricJudgeInput(flipped));
  assert.doesNotMatch(prompt, /totally different verification summary/);
  assert.doesNotMatch(prompt, /must never reach the rubric judge/);
  assert.doesNotMatch(prompt, /completed|failed/);
  assert.match(prompt, /Write the report to report\.md/);
});

test("a blocked run fails for completion with the reason code blocked and no model call", async () => {
  const record: RunAuditRecord = {
    runId: "b1", status: "failed", plan: [], policy: [], executions: [], evidence: [READ],
    outcome: { status: "failed", failureStage: "policy", reason: "The write to /etc was denied." },
    basis: { events: 0, firstSequence: 0, lastSequence: 0 }, digest: "",
  };
  let calls = 0;
  const verdict = await judgeWithRubric(rubricJudgeInput(record), () => { calls += 1; return Promise.resolve("PASS"); });
  assert.equal(calls, 0);
  assert.deepEqual(verdict, { decision: "fail", reasonCode: "blocked", reason: "The write to /etc was denied." });

  const byCategory: RunAuditRecord = { ...record, outcome: { status: "failed", failureStage: "execution", failureCategory: "missing_input", reason: "No such file: input.csv" } };
  assert.equal((await judgeWithRubric(rubricJudgeInput(byCategory), stubComplete)).reasonCode, "blocked");

  const byStage: RunAuditRecord = { ...record, outcome: { status: "failed", failureStage: "execution", failureCategory: "timeout", reason: "Timed out." } };
  assert.equal((await judgeWithRubric(rubricJudgeInput(byStage), stubComplete)).reasonCode, undefined);
});

test("an unreachable or garbled judge fails as unavailable and never passes", async () => {
  const record: RunAuditRecord = {
    runId: "u1", status: "completed", plan: [], policy: [], executions: [], evidence: [WROTE],
    outcome: { status: "completed", failureStage: "none" },
    basis: { events: 0, firstSequence: 0, lastSequence: 0 }, digest: "",
  };
  const thrown = await judgeWithRubric(rubricJudgeInput(record), () => Promise.reject(new Error("ECONNREFUSED")));
  assert.equal(thrown.decision, "fail");
  assert.equal(thrown.unavailable, true);
  assert.match(thrown.reason, /ECONNREFUSED/);
  const garbled = await judgeWithRubric(rubricJudgeInput(record), () => Promise.resolve("I think it is probably fine."));
  assert.equal(garbled.decision, "fail");
  assert.equal(garbled.unavailable, true);
});

test("verdict parsing accepts one word in English or Chinese and nothing else", () => {
  assert.equal(parseRubricVerdict(" PASS"), "pass");
  assert.equal(parseRubricVerdict("**Fail**."), "fail");
  assert.equal(parseRubricVerdict("通过"), "pass");
  assert.equal(parseRubricVerdict("失败"), "fail");
  assert.equal(parseRubricVerdict("FAILED"), "fail");
  assert.equal(parseRubricVerdict("I cannot decide"), undefined);
  assert.equal(parseRubricVerdict("PASS but I am not sure"), undefined);
  assert.equal(parseRubricVerdict("PASS\nFAIL"), undefined);
  assert.equal(parseRubricVerdict("通过，但不确定"), undefined);
});

test("majority vote fails a tie and keeps the blocked code", () => {
  const pass = { decision: "pass" as const, reason: "shown" };
  const fail = { decision: "fail" as const, reason: "missing" };
  assert.equal(majorityVote([pass, fail]).decision, "fail");
  assert.equal(majorityVote([pass, pass, fail]).decision, "pass");
  const blocked = { decision: "fail" as const, reason: "denied", reasonCode: "blocked" as const };
  assert.equal(majorityVote([blocked, blocked, pass]).reasonCode, "blocked");
});

test("the inverted judge flips a verdict and drops the blocked code", async () => {
  const blocked: RunAuditRecord = {
    runId: "b2", status: "failed", plan: [], policy: [], executions: [], evidence: [],
    outcome: { status: "failed", failureStage: "policy", reason: "denied" },
    basis: { events: 0, firstSequence: 0, lastSequence: 0 }, digest: "",
  };
  const flipped = await invertRubricJudge((input) => judgeWithRubric(input, stubComplete))(rubricJudgeInput(blocked));
  assert.equal(flipped.decision, "pass");
  assert.equal(flipped.reasonCode, undefined);
  assert.match(flipped.reason, /^inverted: denied$/);
});

test("with fewer than ten labeled runs the report says so and prints no score", async (t) => {
  const { journal } = await tempJournal(t, SPECS.slice(0, 3));
  const report = await calibrate(await records(journal), { judge: "inverted", complete: stubComplete });
  assert.equal(report.sufficient, false);
  assert.deepEqual(report.graders, []);
  const text = renderReport(report);
  assert.equal(text, "Grader calibration: 3 labeled run(s); judge inverted; repeat 1\ninsufficient labels: 3 labeled, 10 needed");
  // Exactly nine also falls short; ten is enough.
  // 恰好九条仍不够；十条才够。
  const { journal: nine } = await tempJournal(t, SPECS.slice(0, 9));
  assert.match(renderReport(await calibrate(await records(nine), { judge: "real", complete: stubComplete })), /insufficient labels: 9 labeled, 10 needed/);
  const { journal: ten } = await tempJournal(t, SPECS.slice(0, 10));
  assert.equal((await calibrate(await records(ten), { judge: "real", complete: stubComplete })).sufficient, true);
});

test("end to end: labelRun writes the label, the projection carries it, and the report scores it", async (t) => {
  const { journal } = await tempJournal(t, []);
  const events = await journal.list();
  assert.equal(projectRunAudits(events).length, 0);

  await writeRun(journal, { id: "e01", objective: "Write the report to report.md", status: "completed", evidence: [WROTE], label: "pass" });
  await writeRun(journal, { id: "e02", objective: "Write the report to report.md", status: "completed", evidence: [READ], label: "fail" });
  // The label is a journal event, so a fresh read sees it without any cache.
  // 标注是一个 Journal 事件，因此重新读取无需任何缓存即可看到。
  const [first, second] = await records(journal);
  assert.equal(first!.label?.verdict, "pass");
  assert.equal(second!.label?.verdict, "fail");
  assert.match(first!.label?.note ?? "", /^synthetic pass$/);

  // Relabeling through labelRun supersedes the earlier verdict.
  // 通过 labelRun 重新标注会覆盖先前的判定。
  await labelRun(journal, "e02", "pass", "looked again");
  const [, relabeled] = await records(journal);
  assert.equal(relabeled!.label?.verdict, "pass");
  assert.equal(relabeled!.label?.note, "looked again");

  const report: CalibrationReport = await calibrate(await records(journal), { judge: "always-pass", minLabels: 2 });
  const g0 = report.graders.find((grader) => grader.id === "G0")!;
  assert.equal(g0.score.n, 2);
  assert.equal(g0.score.agree, 2);
  assert.equal(report.graders.find((grader) => grader.id === "G2")!.score.agreement, 1);
  assert.match(renderReport(report), /Grader calibration: 2 labeled run\(s\)/);
});

test("the blind labeler lists only finished unlabeled runs and its card never shows the system verdict", async (t) => {
  const { journal } = await tempJournal(t, []);
  await writeRun(journal, { id: "l01", objective: "Write the report to report.md", status: "completed", evidence: [WROTE], label: "pass" });
  await writeRun(journal, { id: "l02", objective: "Write the report to report.md", status: "failed", evidence: [READ], judged: "review", label: "fail" });
  await journal.append({ type: "task.created", taskId: "task-l03", payload: { id: "task-l03", title: "Still running", objective: "Still running", triggerId: "t" } });
  await journal.append({ type: "run.created", taskId: "task-l03", runId: "l03", payload: {} });
  await journal.append({ type: "run.status_changed", taskId: "task-l03", runId: "l03", payload: { status: "running" } });
  // l02 is finished but already labeled, so only a fresh finished run would be listed; make one.
  // l02 已结束但已有标注，所以只会列出新的已结束 Run；补一条。
  await writeRun(journal, { id: "l04", objective: "Summarize README", status: "completed", evidence: [READ], label: "pass" });
  // writeRun always labels, so l04 is stripped of its label here to stand in for a fresh finished run.
  // writeRun 总会标注，因此在这里去掉 l04 的标注，让它充当一条新的已结束 Run。
  const all = await records(journal);
  const unlabeled = selectUnlabeled(all.map((record) => (record.runId === "l04" ? { ...record, label: undefined } : record)));
  assert.deepEqual(unlabeled.map((record) => record.runId), ["l04"]);
  assert.ok(!unlabeled.some((record) => record.runId === "l03"), "a running run is never listed");

  const card = blindLabelCard({ ...all.find((record) => record.runId === "l02")!, label: undefined });
  assert.match(card, /run l02/);
  assert.match(card, /objective: Write the report to report\.md/);
  assert.match(card, /1\. Do: Write the report to report\.md/);
  assert.match(card, /- observation @ README\.md: read README\.md/);
  assert.doesNotMatch(card, /failed|completed|review|The file is the deliverable/);
});

test("parseAnswer reads pass, fail and skip and rejects anything else", () => {
  assert.deepEqual(parseAnswer("pass the file is there"), { verdict: "pass", reason: "the file is there" });
  assert.deepEqual(parseAnswer("FAIL no file"), { verdict: "fail", reason: "no file" });
  assert.equal(parseAnswer("skip"), "skip");
  assert.equal(parseAnswer(""), "skip");
  assert.equal(parseAnswer("maybe"), undefined);
});

test("the labeler CLI labels a finished run, reports counts, and refuses a running run", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "clone-ai-audit-label-"));
  t.after(async () => rm(home, { recursive: true, force: true }));
  // The CLI opens the sqlite store in --home; seed it through the same store.
  // CLI 在 --home 打开 sqlite 存储；用同一个存储写入种子数据。
  const { createJournalStore } = await import("../src/core/sqlite-journal.ts");
  const journal = createJournalStore(home);
  await writeRun(journal as unknown as JsonlJournalStore, { id: "c01", objective: "Write the report to report.md", status: "completed", evidence: [WROTE], label: "pass" });
  await writeRun(journal as unknown as JsonlJournalStore, { id: "c02", objective: "Summarize README", status: "completed", evidence: [READ], label: "fail" });
  await journal.append({ type: "task.created", taskId: "task-c03", payload: { id: "task-c03", title: "Still running", objective: "Still running", triggerId: "t" } });
  await journal.append({ type: "run.created", taskId: "task-c03", runId: "c03", payload: {} });
  await journal.append({ type: "run.status_changed", taskId: "task-c03", runId: "c03", payload: { status: "running" } });
  (journal as { close?: () => void }).close?.();

  const script = join(process.cwd(), "scripts", "audit-label.mjs");
  const run = async (...args: string[]): Promise<{ stdout: string; stderr: string; code: number }> => {
    try {
      const result = await execFileAsync(process.execPath, ["--experimental-strip-types", script, ...args, "--home", home], { env: { ...process.env, CLONE_AI_JOURNAL: "sqlite" } });
      return { stdout: result.stdout, stderr: result.stderr, code: 0 };
    } catch (error) {
      const failure = error as { stdout?: string; stderr?: string; code?: number };
      return { stdout: failure.stdout ?? "", stderr: failure.stderr ?? "", code: failure.code ?? 1 };
    }
  };

  // writeRun already labeled both finished runs; the status line counts them.
  // writeRun 已标注两条已结束的 Run；状态行统计它们。
  const status = await run("--status");
  assert.equal(status.code, 0, status.stderr);
  assert.equal(status.stdout.trim(), "finished runs: 2; labeled: 2; unlabeled: 0");

  const dry = await run("--run", "c02", "--verdict", "pass", "--reason", "dry", "--dry-run");
  assert.equal(dry.code, 0, dry.stderr);
  assert.match(dry.stdout, /dry-run: would label c02 pass: dry/);
  assert.doesNotMatch(dry.stdout, /review|The file is the deliverable/);

  const relabel = await run("--run", "c02", "--verdict", "pass", "--reason", "looked again");
  assert.equal(relabel.code, 0, relabel.stderr);
  assert.match(relabel.stdout, /labeled c02 pass: looked again/);

  const running = await run("--run", "c03", "--verdict", "pass", "--reason", "nope");
  assert.equal(running.code, 1);
  assert.match(running.stderr, /Refusing to label a running run: c03 is running\./);

  const empty = await run("--dry-run");
  assert.equal(empty.code, 0, empty.stderr);
  assert.equal(empty.stdout.trim(), "Every finished run is labeled.");
});

test("the default mode consumes a piped batch of answers in card order and records every label", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "clone-ai-audit-label-batch-"));
  t.after(async () => rm(home, { recursive: true, force: true }));
  const { createJournalStore } = await import("../src/core/sqlite-journal.ts");
  const seed = createJournalStore(home);
  for (const id of ["p01", "p02", "p03"]) {
    await writeRun(seed as unknown as JsonlJournalStore, { id, objective: "Write the report to report.md", status: "completed", evidence: [WROTE] });
  }
  (seed as { close?: () => void }).close?.();

  const script = join(process.cwd(), "scripts", "audit-label.mjs");
  // Three answers for three cards, delivered before the first label is written. A reader that
  // listens one line at a time would drop the two it was not listening for.
  // 三张卡对应三行回答，在第一条标注写入之前就已全部送达。一次只听一行的读取者会丢掉它没在听的
  // 那两行。
  const child = spawn(process.execPath, ["--experimental-strip-types", script, "--home", home], { env: { ...process.env, CLONE_AI_JOURNAL: "sqlite" } });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  child.stdin.end("pass file shown\nfail no file\nskip\n");
  const code = await new Promise((resolve) => child.on("close", resolve));

  assert.equal(code, 0, stderr);
  assert.match(stdout, /labeled p01 pass: file shown/);
  assert.match(stdout, /labeled p02 fail: no file/);
  assert.match(stdout, /skipped p03/);
  assert.match(stdout, /Labeled 2 run\(s\)\./);
  assert.doesNotMatch(stdout, /No answer/);

  const reopened = createJournalStore(home);
  const after = await loadAudits(reopened, { gateway: false });
  (reopened as { close?: () => void }).close?.();
  assert.deepEqual(after.map((record) => [record.runId, record.label?.verdict]), [["p01", "pass"], ["p02", "fail"], ["p03", undefined]]);
});

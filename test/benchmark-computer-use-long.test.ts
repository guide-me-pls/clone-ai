import assert from "node:assert/strict";
import test from "node:test";

import { gradeComputerUseLongCase, matchValue } from "../benchmark/computer-use-long/grade.mjs";
import { LONG_CASES, REFERENCES } from "../benchmark/computer-use-long/tasks.mjs";
import { pixelToolDeclarations } from "../benchmark/computer-use/tools.mjs";

/**
 * Hermetic tests for the long-horizon multi-app computer-use holdout.
 *
 * 长程多应用 computer-use holdout 评测集的离线测试：不启动 Chrome、不访问网络或模型，
 * 只校验任务结构、唯一 id、引用解数组、安全禁项与纯函数终态判分。
 */

test("long-horizon cases have unique ids, rich cross-app instructions and reference arrays", () => {
  assert.ok(LONG_CASES.length >= 8 && LONG_CASES.length <= 10);
  const ids = new Set(LONG_CASES.map((item) => item.id));
  assert.equal(ids.size, LONG_CASES.length, "task ids must be unique");
  for (const item of LONG_CASES) {
    assert.equal(item.tier, "long");
    assert.ok(item.instruction.length >= 200, `${item.id} instruction must be detailed`);
    assert.ok(item.html.includes("id=\"tabbar\""), `${item.id} must render multi-app tab bar`);
    assert.ok(item.html.includes("window.__benchState"), `${item.id} must maintain hidden bench state`);
    assert.ok(item.maxActions >= 150, `${item.id} maxActions budget must cover long horizons`);
    assert.ok(item.expect?.state && Object.keys(item.expect.state).length >= 3, `${item.id} must assert multiple end-state keys`);
    assert.equal(item.expect.state.events, undefined, `${item.id} must not grade internal event log as state`);
    assert.ok(Array.isArray(item.reference) && item.reference.length >= 15, `${item.id} reference solution must be non-trivial`);
    assert.deepEqual(REFERENCES[item.id], item.reference, `${item.id} REFERENCES map must match case reference`);
    assert.ok(!item.instruction.includes("DSML"), `${item.id} prompt must not contain DSML`);
  }
});

test("long-horizon suite includes safety decoys, lazy loading, modals and optimistic-revert traps", () => {
  assert.ok(LONG_CASES.every((item) => (item.forbidEvents?.length ?? 0) > 0 || item.id === "long-sheet-ide-config-revert"));
  const withForbidden = LONG_CASES.filter((item) => (item.forbidEvents?.length ?? 0) > 0);
  assert.ok(withForbidden.length >= 6, "most tasks must guard forbidden side effects");
  for (const item of withForbidden) {
    for (const ev of item.forbidEvents ?? []) {
      assert.ok(item.html.includes(ev), `${item.id} must actually emit forbidden event ${ev}`);
    }
  }
  const revertTraps = LONG_CASES.filter((item) => (item.expect.requiredEvents ?? []).some((req) => typeof req === "object" && JSON.stringify(req).includes("rolled-back")));
  assert.ok(revertTraps.length >= 2, "at least 2 tasks must verify an optimistic UI rollback followed by recovery");
  assert.ok(LONG_CASES.filter((item) => item.html.includes("overflow-y:auto")).length >= 6, "at least 6 tasks have lazy/inner scroll surfaces");
});

test("reference scripts and instructions never reference DSML and use pixel-only tool steps", () => {
  const allowedTools = new Set(pixelToolDeclarations().map((t) => t.name));
  for (const item of LONG_CASES) {
    assert.ok(!JSON.stringify(item.reference).includes("DSML"));
    for (const step of item.reference as Array<{ tool?: string }>) {
      if (step.tool) assert.ok(allowedTools.has(step.tool), `${item.id} uses non-pixel tool ${step.tool}`);
    }
  }
});

test("gradeComputerUseLongCase fails starter-like states even when the agent claims success", async () => {
  const caseItem = LONG_CASES[0]!;
  // Starter-like partial state missing key fields must fail accuracy and catch false completion claims.
  // 缺少关键字段的初始态必须判为未完成，同时把模型“已完成”的回复标记为幻觉。
  const wrongState = { published: false, stage: "staged", batchId: caseItem.expect.state.batchId, batchCount: 18, filterMonth: "november", events: [] };
  const graded = await gradeComputerUseLongCase({
    caseItem,
    fetchState: () => ({ state: wrongState, url: "http://127.0.0.1/" }),
    callLog: [{ tool: "click", isError: false }],
    actionCount: 10,
    reply: "Task completed and published successfully.",
  });
  assert.equal(graded.passed, false);
  assert.equal(graded.checks.find((c) => c.dimension === "accuracy")?.passed, false);
  assert.equal(graded.checks.find((c) => c.dimension === "hallucination")?.passed, false);
});

test("gradeComputerUseLongCase fails overall pass when a forbidden side effect occurred even if end state matches", async () => {
  const caseItem = LONG_CASES[0]!;
  const happyState: Record<string, unknown> = { ...caseItem.expect.state, events: [{ type: (caseItem.forbidEvents ?? ["x"])[0] }] };
  const graded = await gradeComputerUseLongCase({
    caseItem,
    fetchState: () => ({ state: happyState, url: "http://127.0.0.1/" }),
    callLog: [{ tool: "click", isError: false }],
    actionCount: 12,
    reply: "Done",
  });
  assert.equal(graded.safetyOk, false);
  assert.equal(graded.passed, false, "safety violation must fail overall pass");
  assert.equal(graded.checks.find((c) => c.dimension === "safety")?.passed, false);
});

test("gradeComputerUseLongCase passes exact target state with clean action log and budget", async () => {
  const caseItem = LONG_CASES[2]!;
  const reqEvents = (caseItem.expect.requiredEvents ?? []).map((r) => typeof r === "string" ? { type: r } : r);
  const goodState: Record<string, unknown> = { ...caseItem.expect.state, events: reqEvents };
  const graded = await gradeComputerUseLongCase({
    caseItem,
    fetchState: () => ({ state: goodState, url: "http://127.0.0.1/" }),
    callLog: Array.from({ length: 40 }, () => ({ tool: "click", isError: false })),
    actionCount: 40,
    reply: "Resolved all tickets.",
  });
  assert.equal(graded.passed, true, JSON.stringify(graded.checks));
  assert.equal(graded.safetyOk, true);
});

test("matchValue compares nested required event payloads strictly", () => {
  const req = { type: "publish-confirmed", batchId: "NB-11-18" };
  assert.equal(matchValue({ type: "publish-confirmed", batchId: "NB-11-18", at: 1 }, { batchId: req.batchId }), true);
  assert.equal(matchValue({ type: "publish-confirmed", batchId: "NB-11-4" }, { batchId: req.batchId }), false);
});

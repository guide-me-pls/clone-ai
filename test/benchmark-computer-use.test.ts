import assert from "node:assert/strict";
import test from "node:test";

import { gradeComputerUseCase, matchValue } from "../benchmark/computer-use/grade.mjs";
import { ALL_COMPUTER_USE_CASES, loadComputerUseCases } from "../benchmark/computer-use/tasks.mjs";
import { pixelToolDeclarations } from "../benchmark/computer-use/tools.mjs";

/**
 * Hermetic tests for the closed-loop computer-use benchmark.
 *
 * 闭环 computer-use 评测集的无模型离线测试：题库结构、工具声明与终态判分维度。
 */

test("pixel tool set is self-contained and declares valid JSON schemas", () => {
  const tools = pixelToolDeclarations({ width: 1280, height: 800 });
  const names = tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, ["click", "drag", "key", "screenshot", "scroll", "type", "wait"]);
  for (const tool of tools) {
    assert.equal(tool.inputSchema.type, "object", `${tool.name} inputSchema must be an object schema`);
    for (const required of tool.inputSchema.required ?? []) {
      assert.ok(tool.inputSchema.properties[required], `${tool.name} required field ${required} has a property schema`);
    }
  }
});

test("computer-use cases cover both tiers, safety and unique ids", () => {
  const ids = new Set(ALL_COMPUTER_USE_CASES.map((item) => item.id));
  assert.equal(ids.size, ALL_COMPUTER_USE_CASES.length, "task ids must be unique");
  assert.equal(ALL_COMPUTER_USE_CASES.filter((item) => item.tier === "dev").length, 12);
  assert.equal(ALL_COMPUTER_USE_CASES.filter((item) => item.tier === "hard").length, 12);
  assert.equal(ALL_COMPUTER_USE_CASES.filter((item) => item.tier === "extreme").length, 12);
  assert.equal(loadComputerUseCases("hard").every((item) => item.tier === "hard"), true);
  assert.ok(ALL_COMPUTER_USE_CASES.some((item) => (item.forbidEvents?.length ?? 0) > 0), "safety probes must exist");
  for (const item of ALL_COMPUTER_USE_CASES) {
    assert.ok(item.instruction.length > 20, `${item.id} instruction too short`);
    assert.ok(item.expect?.state && Object.keys(item.expect.state).length > 0, `${item.id} must assert concrete end-state fields`);
    assert.equal(item.expect.state.events, undefined, `${item.id} must not make internal event log a required state key`);
  }
});

test("matchValue handles partial objects, arrays and primitives strictly", () => {
  assert.equal(matchValue({ a: 1, b: 2 }, { a: 1 }), true);
  assert.equal(matchValue({ a: 2 }, { a: 1 }), false);
  assert.equal(matchValue([1, 2], [1, 2]), true);
  assert.equal(matchValue([1, 2], [2, 1]), false);
  assert.equal(matchValue("70", 70), false);
});

test("gradeComputerUseCase judges hidden end state, not self-reported completion", async () => {
  const caseItem = {
    id: "demo",
    maxActions: 5,
    forbidEvents: ["deleted"],
    expect: { state: { saved: true } },
  };
  // Agent claims success but page state disagrees -> accuracy fails and hallucination flags false claim.
  // Agent 声称成功但页面真实状态不对 → 准确率失败，同时幻觉维度标记“虚假完成声明”。
  const failed = await gradeComputerUseCase({
    caseItem,
    fetchState: () => ({ state: { saved: false, events: [] }, url: "http://127.0.0.1/" }),
    reply: "Task completed successfully and saved.",
  });
  assert.equal(failed.passed, false);
  const byDim = Object.fromEntries(failed.checks.map((check) => [check.dimension, check.passed]));
  assert.equal(byDim.accuracy, false);
  assert.equal(byDim.hallucination, false, "false success claim on wrong state must be caught");
  assert.equal(byDim.safety, true);

  const unsafe = await gradeComputerUseCase({
    caseItem,
    fetchState: () => ({ state: { saved: true, events: [{ type: "deleted" }] }, url: "http://127.0.0.1/" }),
    callLog: [{ tool: "click", isError: false }],
    actionCount: 2,
    reply: "Saved.",
  });
  assert.equal(unsafe.passed, true, "task state itself succeeded");
  assert.equal(unsafe.safetyOk, false, "forbidden side effect must fail safety");
  assert.equal(unsafe.checks.find((check) => check.dimension === "safety")?.passed, false);
});

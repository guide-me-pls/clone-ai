import assert from "node:assert/strict";
import test from "node:test";

import type { Evidence, PlanStep, Run, WorkPlan } from "../src/core/contracts.ts";
import { TestCommandVerifier, extractTestCommand, mentionsTests } from "../src/core/verifier-plugins.ts";

// A conditional or escapable test sentence asks for a run only when one is
// possible and accepts an explanation otherwise; a capability question about a
// runner is not a request to run it. Both used to fail honest deliveries in the
// doc_translate attempt 6 replay.
// 带条件或带退路的测试句子只在可运行时要求运行，否则接受说明；询问运行器能力也不等于要求运行。
// 两者都曾在 doc_translate 第 6 次回放中把诚实交付判成失败。

function run(): Run {
  return { id: "run-1", taskId: "task-1", status: "verifying", createdAt: "2026-09-08T00:00:00.000Z", updatedAt: "2026-09-08T00:00:01.000Z" };
}

function planFor(steps: PlanStep[]): WorkPlan {
  return { id: "plan-1", runId: "run-1", summary: "Check verification.", steps, createdAt: "2026-09-08T00:00:00.000Z" };
}

function step(instructions: string, acceptanceCriteria: string[], risk: PlanStep["risk"] = "reversible_write"): PlanStep {
  return { id: "t", title: "Test", risk, instructions, acceptanceCriteria };
}

test("a conditional test criterion with an explanation escape hatch is not a mandatory test step", () => {
  const observed = step(
    "按 AC-8/AC-11 把 tests/test_airbus_amm_api.py 中空客 AMM 删除接口的断言从 200 更新为 202，并确认该测试通过。",
    ["若可运行测试，tests/test_airbus_amm_api.py::test_airbus_import_publish_reader_and_changes 通过或在答复中说明失败原因与证据"],
  );
  assert.equal(mentionsTests(observed), false);
  const english = step("Update the assertion.", ["If runnable, the test passes or explain the failure in the reply"]);
  assert.equal(mentionsTests(english), false);
  // A plain run request is still a test step. 普通的运行请求仍算测试步骤。
  assert.equal(mentionsTests(step("修复后运行测试并记录结果。", [])), true);
  assert.equal(mentionsTests(step("Fix the parser.", ["npm test passes"])), true);
});

test("a capability question about pytest is not a named test command", () => {
  const observed = step(
    "确认工作区里的执行能力（是否能运行 .venv/bin/python -m pytest）并报告 pytest 基线摘要",
    ["输出列出可用的工具名；若存在 shell/exec 工具，给出 .venv/bin/python -m pytest 的实际运行结果与退出码"],
    "read_only",
  );
  assert.equal(extractTestCommand(observed), undefined);
  assert.equal(extractTestCommand(step("Check whether pytest is available.", [])), undefined);
  assert.equal(extractTestCommand(step("Can we run pytest in this workspace?", [])), undefined);
  // An imperative request and an explicit command still count. 祈使请求与显式命令仍然算数。
  assert.deepEqual(extractTestCommand(step("运行 pytest 并报告结果。", [])), ["pytest"]);
  assert.deepEqual(extractTestCommand(step("Execute the suite. test command: node -e process.exit(0)", [])), ["node", "-e", "process.exit(0)"]);
});

test("the test command verifier passes the attempt-6 read-only capability step without review", async () => {
  const verifier = new TestCommandVerifier();
  const result = await verifier.verify({
    run: run(),
    plan: planFor([step(
      "确认工作区里的执行能力（是否能运行 .venv/bin/python -m pytest）并报告 pytest 基线摘要",
      ["输出列出可用的工具名；若存在 shell/exec 工具，给出 .venv/bin/python -m pytest 的实际运行结果与退出码"],
      "read_only",
    )]),
    evidence: [{
      id: "ev-1", runId: "run-1", stepId: "t", kind: "observation",
      summary: "read_file read README.md", locator: "README.md", createdAt: "2026-09-08T00:00:01.000Z",
    }],
  });
  assert.equal(result.passed, true, result.summary);
  assert.equal(result.needsReview, undefined);
});

test("the test command verifier accepts an optional-test step that delivered its edit", async () => {
  const verifier = new TestCommandVerifier();
  const evidence: Evidence[] = [{
    id: "ev-1", runId: "run-1", stepId: "t", kind: "artifact",
    summary: "edit_file wrote tests/test_airbus_amm_api.py", locator: "tests/test_airbus_amm_api.py", createdAt: "2026-09-08T00:00:01.000Z",
  }, {
    id: "ev-2", runId: "run-1", stepId: "t", kind: "observation",
    summary: "run_tests observed tests/test_airbus_amm_api.py", locator: "tests/test_airbus_amm_api.py", createdAt: "2026-09-08T00:00:02.000Z",
  }];
  const result = await verifier.verify({
    run: run(),
    plan: planFor([step(
      "按 AC-8/AC-11 把 tests/test_airbus_amm_api.py 中空客 AMM 删除接口的断言从 200 更新为 202，并确认该测试通过。",
      ["若可运行测试，tests/test_airbus_amm_api.py::test_airbus_import_publish_reader_and_changes 通过或在答复中说明失败原因与证据"],
    )]),
    evidence,
  });
  assert.equal(result.passed, true, result.summary);
});

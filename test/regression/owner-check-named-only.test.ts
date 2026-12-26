import test from "node:test";
import assert from "node:assert/strict";
import { hasExplicitOwnerCheck } from "../../src/core/bug-delivery-verifier.ts";
import type { PlanStep } from "../../src/core/contracts.ts";

function step(workerBrief: string): PlanStep {
  return { risk: "reversible_write", workerBrief } as unknown as PlanStep;
}

test("prose 测试通过 without a named Approved check is not an owner check", () => {
  const s = step("Owner request:\n修一个线上缺陷，请修改代码并确保测试通过。");
  assert.equal(hasExplicitOwnerCheck(s), false);
});

test("prose 跑通测试 without a named Approved check is not an owner check", () => {
  const s = step("Owner request:\n修 bug，请运行测试并跑通测试。");
  assert.equal(hasExplicitOwnerCheck(s), false);
});

test("explicit named Approved check still counts", () => {
  const s = step("Owner request:\n修 bug Approved check: test");
  assert.equal(hasExplicitOwnerCheck(s), true);
});

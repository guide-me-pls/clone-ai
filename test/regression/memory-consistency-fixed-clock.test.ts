import assert from "node:assert/strict";
import test from "node:test";

import { CONSISTENCY_SCENARIOS, runConsistencySuite } from "../../src/eval/memory-consistency.ts";

// The built-in consistency scenarios use fixed 2026-10/11 memory dates, so the suite must score
// them at a fixed evaluation clock rather than the wall clock; otherwise recency decay falls
// below the context score floor and the current truth memory is filtered out.
// 内置一致性场景使用固定的 2026-10/11 记忆日期，因此套件必须以固定的评估时钟评分，而不是真实时钟；
// 否则新近度衰减会低于上下文的分数下限，当前事实记忆会被过滤掉。
test("memory consistency suite passes every default scenario at its fixed evaluation time", async () => {
  const report = await runConsistencySuite(CONSISTENCY_SCENARIOS);
  for (const scenario of report.scenarios) {
    assert.equal(scenario.missingTruth, false, `${scenario.id}: truth missing`);
    assert.deepEqual(scenario.contaminated, [], `${scenario.id}: contaminated by superseded memory`);
  }
  assert.equal(report.total, 4);
  assert.equal(report.passed, 4);
  assert.equal(report.contaminationRate, 0);
});

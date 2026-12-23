import assert from "node:assert/strict";
import test from "node:test";

import { listStarterScenarios, starterScenarioIds } from "../src/product/starter-scenarios.ts";

test("the starter catalog is stable and bilingual", () => {
  const ids = starterScenarioIds();
  assert.deepEqual(ids, [
    "deep-research",
    "document-delivery",
    "code-repair",
    "daily-focus",
    "memory-review",
    "weekday-brief",
  ]);
  const zh = listStarterScenarios("zh-CN", {
    model: true,
    network: true,
    schedule: true,
    mobile: true,
  });
  const en = listStarterScenarios("en", {
    model: true,
    network: true,
    schedule: true,
    mobile: true,
  });
  assert.equal(zh.length, en.length);
  for (const [index, starter] of zh.entries()) {
    assert.equal(starter.id, en[index]?.id);
    assert.ok(starter.title.length > 0);
    assert.ok(starter.description.length > 0);
    assert.ok(starter.prompt.length > 0);
    assert.ok(starter.safety.length > 0);
    assert.equal(starter.available, true);
    assert.deepEqual(starter.blockedBy, []);
    assert.doesNotMatch(JSON.stringify(starter), /workspace|工作区/i);
  }
  assert.match(zh[0]!.prompt, /不要直接执行外部动作/);
  assert.match(en[0]!.prompt, /do not take external actions yet/);
});

test("missing prerequisites are named, not hidden", () => {
  const starters = listStarterScenarios("zh-CN", {
    model: false,
    network: false,
    schedule: false,
    mobile: false,
  });
  const research = starters.find((starter) => starter.id === "deep-research");
  assert.equal(research?.available, false);
  assert.deepEqual(research?.blockedBy, ["模型", "网络工具"]);
  const document = starters.find((starter) => starter.id === "document-delivery");
  assert.deepEqual(document?.blockedBy, ["模型"]);
  const code = starters.find((starter) => starter.id === "code-repair");
  assert.deepEqual(code?.blockedBy, ["模型"]);
  const brief = starters.find((starter) => starter.id === "weekday-brief");
  assert.deepEqual(brief?.blockedBy, ["模型", "定时器"]);
});

test("a starter prompt is a suggestion, not an execution request", () => {
  const starters = listStarterScenarios("zh-CN", {
    model: true,
    network: true,
    schedule: true,
    mobile: true,
  });
  for (const starter of starters) {
    assert.ok(starter.prompt.length > 0);
    assert.equal(starter.prompt.includes("自动发送"), false);
    assert.equal(starter.prompt.includes("直接执行"), starter.id === "deep-research" ? true : false);
  }
});

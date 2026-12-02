import assert from "node:assert/strict";
import test from "node:test";

import { buildFallbackPlan } from "../../src/planning/fallback-planner.ts";

/** External action cues inside ordinary words must not trigger routing.
 * 普通单词中的外部动作词不应触发外部路由。 */
const objectives = [
  "Summarize the payment notes in the notes folder and report the totals",
  "Read the workbooks in the finance folder and list the sheet names",
  "Compose a reply to the buyer who asked about the invoice",
  "Open the notebook and summarize the meeting notes",
  "Show the sender of each message in the inbox",
  "List the uploads from last week with their sizes",
];

const externalRoster = new Set(["worker", "external-operator"]);
const productionRoster = new Set(["worker"]);

test("ordinary words do not produce external action steps", () => {
  for (const query of objectives) {
    const plan = buildFallbackPlan(query, externalRoster);
    assert.deepEqual(plan.steps.map((step) => step.id), ["direct-response"], query);
    assert.equal(plan.steps[0]?.risk, "read_only", query);
  }
  for (const query of objectives) {
    const plan = buildFallbackPlan(query, productionRoster);
    assert.deepEqual(plan.steps.map((step) => step.id), ["direct-response"], query);
  }
});

test("whole-word external actions still require the connector", () => {
  for (const [query, risk] of [
    ["pay the invoice now", "irreversible"],
    ["book the meeting room", "external_side_effect"],
  ] as const) {
    const plan = buildFallbackPlan(query, externalRoster);
    assert.deepEqual(plan.steps.map((step) => step.id), ["direct-response", "external-commitment"], query);
    assert.equal(plan.steps[1]?.risk, risk, query);
    assert.throws(() => buildFallbackPlan(query, productionRoster), /外部动作连接器尚未实现/);
  }
});

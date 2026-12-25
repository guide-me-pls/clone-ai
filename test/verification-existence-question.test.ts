import assert from "node:assert/strict";
import test from "node:test";

import type { PlanStep } from "../src/core/contracts.ts";
import { extractFileExpectations } from "../src/core/verification.ts";

// The doc_translate manual-runtime replay failed a read-only inventory Worker
// because its brief asked "whether scripts/ensure_manual_indexes.py exists"
// and the verifier read that path as a promised deliverable.
// doc_translate 手册运行时回放中，一个只读盘点 Worker 因为简报里问
// “whether scripts/ensure_manual_indexes.py exists” 被验证器当成承诺交付该文件而失败。
test("an existence question in a read-only brief is not a promised file", () => {
  const step: PlanStep = {
    id: "read-only-lookup",
    title: "只读查看并回答",
    risk: "read_only",
    instructions: "Inventory query hot paths, schemas/indexes, frontend presence, and docs/change-record conventions relevant to the refactor acceptance criteria.",
    workerBrief: "Check whether any frontend source exists. Check docs/changes/* plan.md/change-record.yaml conventions and whether scripts/ensure_manual_indexes.py exists. Return exact absolute paths, symbols, line ranges and concise facts. Do not modify files. Stop after reporting.",
    acceptanceCriteria: [
      "States whether a frontend directory exists in this workspace and lists existing docs/changes/manual-runtime-refactor or scripts/ensure_manual_indexes if any.",
    ],
  };
  assert.deepEqual(extractFileExpectations(step), []);
});

test("an existence question in Chinese is not a promised file", () => {
  const step: PlanStep = {
    id: "read-only-lookup",
    title: "只读查看并回答",
    risk: "read_only",
    instructions: "检查 scripts/ensure_manual_indexes.py 是否存在，并汇报结果。",
    acceptanceCriteria: ["说明 scripts/ensure_manual_indexes.py 是否存在。"],
  };
  assert.deepEqual(extractFileExpectations(step), []);
});

test("a list of paths inside a whether-exists question is not a set of promised files", () => {
  const step: PlanStep = {
    id: "read-only-lookup",
    title: "只读查看并回答",
    risk: "read_only",
    instructions: "Inspect the workspace environment and report baseline facts.",
    workerBrief: "5. Check whether directories scripts/ensure_manual_indexes.py, docs/changes/manual-runtime-refactor/, REFACTOR_REPORT.md exist.\nStop after reporting these facts.",
    acceptanceCriteria: ["Report lists available tools and top-level manual runtime modules."],
  };
  assert.deepEqual(extractFileExpectations(step), []);
});

test("a real deliverable beside an existence question is still expected", () => {
  const step: PlanStep = {
    id: "write-report",
    title: "Write report",
    risk: "reversible_write",
    instructions: "Write REFACTOR_REPORT.md with the findings.",
    acceptanceCriteria: ["REFACTOR_REPORT.md exists and lists whether scripts/ensure_manual_indexes.py exists."],
  };
  const paths = extractFileExpectations(step).map((item) => item.path);
  assert.ok(paths.includes("REFACTOR_REPORT.md"), "the deliverable stays a file expectation");
  assert.ok(!paths.includes("scripts/ensure_manual_indexes.py"), "the existence question is not a deliverable");
});

test("a path corrected to another location is not a promised file", () => {
  const step: PlanStep = {
    id: "read-only-lookup",
    title: "只读查看并回答",
    risk: "read_only",
    instructions: "Map the Airbus AMM domain implementation and tests in this workspace.",
    workerBrief: "Read these files in the workspace and produce a concise structured map: - services/airbus_amm_api.py is in api/airbus_amm_api.py; also services/airbus_amm_import.py, airbus_amm_worker.py.",
    acceptanceCriteria: ["Structured map returned with exact file:line anchors."],
  };
  const paths = extractFileExpectations(step).map((item) => item.path);
  assert.ok(!paths.includes("services/airbus_amm_api.py"), "the corrected path is not a deliverable");
  assert.ok(paths.includes("services/airbus_amm_import.py"), "a real file named in the same list stays expected");
});

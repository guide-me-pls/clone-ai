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

// Attempt 4 of the doc_translate replay failed a completed text-gateway run
// because an acceptance criterion said "/api/translate normalization and no
// hardcoded 10.236.167.96 fallback" and the verifier read that phrase as an
// absolute filesystem path outside the workspace.
// doc_translate 回放第 4 次中，一个已完成的文本网关运行被判失败：验收标准写着
// "/api/translate normalization and no hardcoded 10.236.167.96 fallback"，
// 验证器把这段短语当成了工作区之外的绝对文件路径。
test("a URL path followed by prose is not a filesystem promise", () => {
  const step: PlanStep = {
    id: "local-delivery",
    title: "在本地完成请求",
    risk: "reversible_write",
    instructions: "新建统一文本翻译网关模块 services/text_translation_gateway.py 及其单元测试。",
    acceptanceCriteria: [
      "endpoint resolution order MANUAL_TRANSLATION_API_URL -> [translation].api_url -> [translation].api_text -> [translation].amm_api_url with /api/translate normalization and no hardcoded 10.236.167.96 fallback",
      "services/text_translation_gateway.py exists and exports TextTranslationGateway",
    ],
  };
  const paths = extractFileExpectations(step).map((item) => item.path);
  assert.ok(paths.includes("services/text_translation_gateway.py"));
  assert.ok(!paths.some((path) => path.includes("normalization")), "the prose after /api/translate is not a path");
});

// Attempt 4 failed the manual_restart_guard run because its brief said an
// extra test file could be written "若确有必要" (if truly necessary) and the
// verifier read the optional path as a promised deliverable.
// 第 4 次回放中 manual_restart_guard 运行被判失败：简报说“若确有必要”可再写一个测试文件，
// 验证器把这个可选路径当成了承诺交付物。
test("an optional file in a boundary sentence is not a promised file", () => {
  const step: PlanStep = {
    id: "local-delivery",
    title: "在本地完成请求",
    risk: "reversible_write",
    instructions: "把既有 services/manual_restart_guard.py 的 MEL 孤儿对账改为委托新的 services/restart_recovery.py，并同步更新 tests/test_manual_restart_failover.py 到新契约。",
    workerBrief: "边界：只允许写 services/manual_restart_guard.py 与 tests/test_manual_restart_failover.py（若确有必要可再写 tests/test_manual_restart_guard.py 新测试文件，但不改其他源码）。不要修改 services/restart_recovery.py。",
    acceptanceCriteria: ["services/manual_restart_guard.py delegates orphaned MEL rows to the unified restart recovery policy"],
  };
  const paths = extractFileExpectations(step).map((item) => item.path);
  assert.ok(!paths.includes("tests/test_manual_restart_guard.py"), "the optional file is not a promised deliverable");
  assert.ok(paths.includes("services/manual_restart_guard.py"), "the required file stays expected");
});

// Attempt 6 failed a completed translation-gateway run because an acceptance
// criterion mentioned `threading.Lock` and the verifier read it as a missing
// file with the `.lock` extension.
// 第 6 次回放中一个已完成的翻译网关运行被判失败：验收标准提到 `threading.Lock`，
// 验证器把它读成了扩展名为 `.lock` 的缺失文件。
test("a dotted class name is not a file promise", () => {
  const step: PlanStep = {
    id: "local-delivery",
    title: "在本地完成请求",
    risk: "reversible_write",
    instructions: "新增统一 TextTranslationGateway/GraphicTranslationGateway 并接入翻译链路，停用 SVG 翻译",
    acceptanceCriteria: ["使用 threading.Lock 保护共享状态，文件已创建并包含 threading.Lock"],
  };
  const paths = extractFileExpectations(step).map((item) => item.path);
  assert.ok(!paths.includes("threading.Lock"), "a dotted class name is not a file");
});

// Attempt 6 failed the runtime-wiring run because a criterion said
// "changes_page 改为 SQL func.count() + .limit/.offset" and the verifier read
// `.limit/.offset` as a relative file path.
// 第 6 次回放中 runtime-wiring 运行被判失败：验收标准写着
// “changes_page 改为 SQL func.count() + .limit/.offset”，验证器把 `.limit/.offset` 读成了相对文件路径。
test("a slash-separated pair of dotted methods is code syntax, not a path", () => {
  const step: PlanStep = {
    id: "local-delivery",
    title: "在本地完成请求",
    risk: "reversible_write",
    instructions: "D) 读取优化（AC-10）：services/airbus_amm_read.py 的 catalog 用 defer 排除 change_descriptions / change_descriptions_zh（返回结构不变）；changes_page 改为 SQL func.count() + .limit/.offset，返回字段不变。",
    acceptanceCriteria: [],
  };
  const paths = extractFileExpectations(step).map((item) => item.path);
  assert.ok(paths.includes("services/airbus_amm_read.py"));
  assert.ok(!paths.includes(".limit/.offset"), "dotted method names are not a file path");
});

import assert from "node:assert/strict";
import test from "node:test";

import { sourceRequestChecks } from "../../src/planning/source-edit-request.ts";

// A plain owner bug-fix request must be graded by the installed test check,
// instead of falling back to a prose placeholder criterion that lets the
// Kernel mark wrong patches as completed.
// 普通的用户修 bug 请求必须以已安装的测试检查来验收，而不是退回纯文字验收标准，
// 否则 Kernel 会把错误的补丁标记为已完成。
test("sourceRequestChecks defaults to the installed test check without an explicit request", () => {
  assert.deepEqual(sourceRequestChecks("修复 TDMS 用户权限问题", ["test"]), ["test"]);
  assert.deepEqual(sourceRequestChecks("Fix the bug in parser.py", ["test", "lint"]), ["test"]);
});

// Skipping tests and workspaces without an installed test check keep the old
// empty result, so their delivery behavior is unchanged.
// 明确跳过测试、以及未安装测试检查的工作区仍然返回空结果，交付行为保持不变。
test("sourceRequestChecks keeps empty checks when tests are skipped or not installed", () => {
  assert.deepEqual(sourceRequestChecks("修改代码但不要运行测试", ["test"]), []);
  assert.deepEqual(sourceRequestChecks("修改代码", []), []);
});

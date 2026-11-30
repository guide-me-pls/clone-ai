import assert from "node:assert/strict";
import { test } from "node:test";
import { buildFallbackPlan } from "../../src/planning/fallback-planner.ts";

test("commit references and prohibitions remain local while external actions are rejected", () => {
  const localRequests = [
    "把 cli-repo（在 /tmp/clone-defects/planner/ws/cli-repo）最近三次提交各做了什么整理成一个文件 /tmp/clone-defects/planner/ws/notes/commits.md：每条写提交说明，按时间倒序。",
    "整理一下仓库最近五次提交说明，写成 notes/commits.md。",
    "看看 git log，把提交记录整理成一张表，写到 out/commits.md。",
    "把笔记里提到的工具整理成表格，存到 notes/tools/tools.md，不要提交 git。",
    "整理成周报，写到 reports/weekly.md，提交前先问我。",
    "修复 src/slugify.js，只改实现，无需提交。",
    "看看这些未提交的文件，告诉我有什么风险。",
    "只读审查 doc_translate 那 9 个未提交的 ToolBox 文件。",
  ];
  for (const query of localRequests) {
    assert.doesNotThrow(() => {
      const plan = buildFallbackPlan(query, new Set(["worker"]));
      assert.equal(plan.steps.some((step) => step.id === "external-commitment"), false, query);
    }, query);
  }

  const externalRequests = [
    "把结论发给团队。",
    "只读审查后提交 PR。",
    "提交这些改动。",
    "把周报发布到公司博客。",
  ];
  for (const query of externalRequests) {
    assert.throws(() => buildFallbackPlan(query, new Set(["worker"])), /外部动作连接器尚未实现/, query);
  }
});

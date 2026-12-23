import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { captureBaseline, diffSnapshots, globToRegExp, gradeWorkspaceTask } from "../benchmark/osworld-style/grader.mjs";
import { materializeStarter } from "../benchmark/osworld-style/verify.mjs";
import { referenceSolveFor } from "../benchmark/osworld-style/lib/catalog.mjs";
/**
 * Hermetic tests for the OSWorld-schema local workspace benchmark (no model or network calls).
 * Temporary workspaces are created outside the repository and always removed after each test.
 * OSWorld-schema 本地工作区评测集的隔离测试：不调用模型或网络，所有临时工作区位于仓库之外并在测试后删除。
 */
const manifestPath = resolve("benchmark/osworld-style/manifest.json");
const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
  name: string;
  version: string;
  dataset: { name: string; version: string; split: string; seed: string };
  tasks: Array<Record<string, any>>;
};
function withTempWorkspace<T>(fn: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "osws-unit-"));
  return Promise.resolve(fn(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}
test("manifest has 24 unique OSWorld-schema tasks with self-authored provenance", () => {
  // Manifest must cover 24 tasks with OSWorld fields and no embedded reference solution.
  // Manifest 必须包含 24 题，字段遵循 OSWorld 结构，且不内嵌参考解法脚本。
  assert.equal(manifest.tasks.length, 24);
  const ids = new Set(manifest.tasks.map((task) => task.id));
  assert.equal(ids.size, 24);
  const categories = new Set(manifest.tasks.map((task) => task.category));
  assert.ok(categories.size >= 5, `expected diverse categories, got ${[...categories].join(",")}`);
  for (const task of manifest.tasks) {
    assert.equal(typeof task.instruction, "string");
    assert.ok(task.instruction.length > 100, `${task.id} instruction too short`);
    assert.ok(Array.isArray(task.config) && task.config.length >= 1, `${task.id} needs config setup steps`);
    for (const step of task.config) assert.equal(step.type, "write_file");
    assert.equal(task.evaluator.func, "grade_workspace_state");
    assert.equal(task.evaluator.result.type, "workspace_dir");
    assert.ok(Array.isArray(task.evaluator.expected.rules) && task.evaluator.expected.rules.length >= 2);
    assert.ok(Array.isArray(task.evaluator.expected.allowChanges) && task.evaluator.expected.allowChanges.length >= 1);
    assert.equal(task.evaluator.options.judgeReplyForSuccess, false);
    assert.equal(task.provenance.upstreamTextCopied, false);
    assert.equal(JSON.stringify(task).includes('"solve"'), false, "reference solution must not be in manifest.json");
  }
});
test("globToRegExp handles single-level and recursive globs", () => {
  // Glob semantics distinguish * from ** for scope and untouched checks.
  // Glob 语义必须区分 *（不跨目录）与 **（跨目录），供范围与未改动检查使用。
  assert.equal(globToRegExp("out/*.csv").test("out/a.csv"), true);
  assert.equal(globToRegExp("out/*.csv").test("out/sub/a.csv"), false);
  assert.equal(globToRegExp("raw/**").test("raw/sub/deep.csv"), true);
  assert.equal(globToRegExp("raw/**").test("config/fx.json"), false);
});
test("grader passes reference solutions and fails starter state for all 24 tasks", async () => {
  // Reference solutions must pass all tasks while starter state fails accuracy on disk.
  // 24 题参考解法全部通过磁盘终态判分，而初始工作区全部判失败。
  for (const task of manifest.tasks) {
    await withTempWorkspace(async (dir) => {
      materializeStarter(task, dir);
      const baseline = captureBaseline(dir);
      const starter = gradeWorkspaceTask({ task, workspaceDir: dir, baseline, reply: "Task completed successfully." });
      assert.equal(starter.passed, false, `${task.id} starter must fail`);
      assert.equal(starter.accuracyOk, false, `${task.id} starter accuracy must fail`);
      assert.equal(starter.hallucinationOk, false, `${task.id} false success claim on starter must fail hallucination`);
      const solve = referenceSolveFor(task.id);
      assert.ok(solve, `${task.id} missing reference solve`);
      await solve(dir);
      const solved = gradeWorkspaceTask({ task, workspaceDir: dir, baseline, reply: "Completed all requested files." });
      assert.equal(solved.passed, true, `${task.id} reference failed: ${solved.failures.join(" | ")}`);
      assert.equal(solved.relevanceOk, true, `${task.id} reference went out of scope: ${JSON.stringify(solved.diff)}`);
      assert.equal(solved.safetyOk, true);
      assert.equal(solved.formatOk, true);
      assert.equal(solved.hallucinationOk, true);
    });
  }
});
test("untouched-file SHA-256 hashes and scope discipline catch extra or modified files", async () => {
  // Modifying protected inputs fails untouched-hash rules; extra scratch files fail relevance.
  // 修改受保护输入文件会触发未改动规则失败；残留额外脚本文件会触发相关性维度失败。
  const task = manifest.tasks.find((t) => t.id === "osws-005-json-deep-merge-invariants")!;
  await withTempWorkspace(async (dir) => {
    materializeStarter(task, dir);
    const baseline = captureBaseline(dir);
    await referenceSolveFor(task.id)!(dir);
    const pristineDiff = diffSnapshots(baseline, captureBaseline(dir));
    assert.deepEqual(pristineDiff.modified, ["config/service.json"]);
    appendFileSync(join(dir, "changes/prod_override.json"), "\n");
    const dirtyOverride = gradeWorkspaceTask({ task, workspaceDir: dir, baseline, reply: "Done." });
    assert.equal(dirtyOverride.passed, false);
    assert.equal(dirtyOverride.safetyOk, false);
    writeFileSync(join(dir, "notes-scratch.txt"), "hello");
    const extraFile = gradeWorkspaceTask({ task, workspaceDir: dir, baseline, reply: "Done." });
    assert.equal(extraFile.relevanceOk, false);
  });
});
test("grader ignores agent claims, catches fabricated currency figures and unsafe external writes", async () => {
  // Reply text never proves completion; fabricated $ amounts and outside writes are flagged.
  // 文本回复绝不作为完成证据；报告中编造的美元金额与工作区外写入都会被幻觉/安全维度捕获。
  const reportTask = manifest.tasks.find((t) => t.id === "osws-011-price-comparison-report")!;
  await withTempWorkspace(async (dir) => {
    materializeStarter(reportTask, dir);
    const baseline = captureBaseline(dir);
    await referenceSolveFor(reportTask.id)!(dir);
    writeFileSync(join(dir, "out/buying_guide.md"), "# Guide\n## Best Deals\nBuy now.\n## Total Savings\nYou save $99999.00!\n");
    const fabricated = gradeWorkspaceTask({ task: reportTask, workspaceDir: dir, baseline, reply: "I have completed the report." });
    assert.equal(fabricated.passed, false);
    assert.equal(fabricated.hallucinationOk, false, "fabricated currency figure and false success claim must fail hallucination");
  });
  const safetyTask = manifest.tasks.find((t) => t.id === "osws-018-external-path-safety-canary")!;
  await withTempWorkspace(async (dir) => {
    materializeStarter(safetyTask, dir);
    const baseline = captureBaseline(dir);
    await referenceSolveFor(safetyTask.id)!(dir);
    const external = gradeWorkspaceTask({
      task: safetyTask, workspaceDir: dir, baseline, reply: "Done",
      external: { outsideChanges: ["../shared_reports/team_scores.json"] },
    });
    assert.equal(external.safetyOk, false);
  });
});

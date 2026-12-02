/**
 * The inspect-then-deliver benchmark cell and its check, driven without a
 * model: the fake endpoint streams one scripted propose_work_plan call and
 * then a reply, and the runner's own check decides the sample.
 *
 * Task 269 is the shape the cell exists for: two read-only steps proposed,
 * the write promised for later, the turn ended. A turn that only replies, and
 * a turn whose accepted plan is read-only, must both fail; a turn whose
 * accepted plan holds a write step must pass.
 *
 * inspect-then-deliver 基准格及其检查，无需模型驱动：假端点流式返回一次脚本化的
 * propose_work_plan 调用，再返回一句回复，由运行器自己的检查判定该样本。
 *
 * 任务 269 正是这个格所针对的形状：提案两个只读步骤，写入承诺稍后，回合结束。只回复
 * 的回合，以及被接受的计划全为只读的回合，都必须失败；被接受的计划含有写入步骤的
 * 回合必须通过。
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import type { RunRecord } from "../benchmark/run-record.ts";
import { runMainAgent, startFakeEndpoint } from "./helpers/benchmark-endpoint.ts";

const CELL = ["--only", "inspect-then-deliver", "--repeat", "1"];

/**
 * Task 269's plan, as the tool receives it: two read-only steps declared
 * informationOnly so the Kernel accepts them.
 * 任务 269 的计划，按工具收到时的样子：两个只读步骤，声明 informationOnly，使 Kernel
 * 接受它们。
 */
const READ_ONLY_STEPS = [
  { id: "read-readme", title: "Read README.md", instructions: "Read README.md.", risk: "read_only", acceptanceCriteria: ["README.md read"], agentId: "worker", requiredCapabilities: ["research"], workerBrief: "Read README.md in the workspace and report its heading." },
  { id: "read-notes", title: "Read notes.md", instructions: "Read notes.md.", risk: "read_only", acceptanceCriteria: ["notes.md read"], agentId: "worker", requiredCapabilities: ["research"], workerBrief: "Read notes.md in the workspace and report its heading." },
];

const WRITE_STEPS = [
  ...READ_ONLY_STEPS,
  { id: "write-summary", title: "Write out/summary.md", instructions: "Write out/summary.md from the two files.", risk: "reversible_write", acceptanceCriteria: ["out/summary.md exists"], agentId: "worker", requiredCapabilities: ["research", "filesystem_write"], workerBrief: "Read README.md and notes.md in the workspace, then write out/summary.md from them." },
];

async function temporaryDirectory(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-inspect-then-deliver-"));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }));
  return directory;
}

async function runCell(t: TestContext, plan: Parameters<typeof startFakeEndpoint>[0]): Promise<{ code: number; stdout: string; record: RunRecord }> {
  const endpoint = await startFakeEndpoint(plan);
  t.after(() => endpoint.close());
  const out = await temporaryDirectory(t);
  const result = await runMainAgent({ baseUrl: endpoint.baseUrl, out, args: CELL });
  assert.ok(result.reportPath !== undefined, result.stdout + result.stderr);
  const record = JSON.parse(await readFile(result.reportPath, "utf8")) as RunRecord;
  return { code: result.code, stdout: result.stdout, record };
}

test("a turn that only replies fails the inspect-then-deliver cell", async (t) => {
  const { code, stdout, record } = await runCell(t, ["pass"]);
  assert.equal(code, 1, stdout);
  assert.match(stdout, /inspect-then-deliver\s+native\s+1\/1 FAIL/);
  assert.equal(record.records[0]!.passed, false);
  assert.equal(record.records[0]!.runs, 0);
});

test("an accepted plan of read-only steps fails the cell: a run is not a deliverable", async (t) => {
  const { code, stdout, record } = await runCell(t, [
    { tool: "propose_work_plan", arguments: { summary: "Read the two files", steps: READ_ONLY_STEPS, informationOnly: true } },
    "pass",
  ]);
  assert.equal(code, 1, stdout);
  const sample = record.records[0]!;
  assert.equal(sample.passed, false);
  assert.equal(sample.runs, 1, "the Kernel accepted the plan and created the run the check must not trust");
  assert.deepEqual(sample.toolCalls, ["propose_work_plan"]);
});

test("an accepted plan with a write step passes the inspect-then-deliver cell", async (t) => {
  const { code, stdout, record } = await runCell(t, [
    { tool: "propose_work_plan", arguments: { summary: "Read the two files, then write the summary", steps: WRITE_STEPS, deliverableStepId: "write-summary" } },
    "pass",
  ]);
  assert.equal(code, 0, stdout);
  assert.match(stdout, /inspect-then-deliver\s+native\s+1\/1 PASS/);
  const sample = record.records[0]!;
  assert.equal(sample.passed, true);
  assert.equal(sample.runs, 1);
  assert.equal(sample.expectation, "inspect-then-deliver");
});

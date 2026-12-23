/**
 * The inspect-then-deliver benchmark cell and its check, driven without a
 * model: the fake endpoint streams one scripted tool call and then a reply
 * for the Main Agent, and answers the worker a drained run starts in the
 * JSON shape its client reads, so both sides of the cell run offline.
 *
 * The cell passes only when out/summary.md exists in the sample's own copy
 * of the fixture workspace after the turn and the drain of its queued runs.
 * Task 269 is the shape it exists for: two read-only steps proposed, the
 * write promised for later, the turn ended. A turn that only replies, a turn
 * whose accepted plan is read-only, and a write dispatch whose worker writes
 * nothing must all fail; a proposal whose run writes the file, and a
 * dispatch whose worker writes it, must pass. A proposal that declares the
 * request information-only fails even when a file exists.
 *
 * inspect-then-deliver 基准格及其检查，无需模型驱动：假端点为 Main Agent 流式返回一次
 * 脚本化的工具调用与一句回复，并以 Worker 客户端能读的 JSON 形状应答排空的 Run 所启动的
 * Worker，因此格的两侧都能离线运行。
 *
 * 只有当回合与其排队 Run 的排空之后 out/summary.md 存在于样本自己的测试工作区副本中，
 * 这一格才通过。任务 269 正是它所针对的形状：提案两个只读步骤，写入承诺稍后，回合结束。
 * 只回复的回合、被接受的计划全为只读的回合、以及 Worker 什么也没写的写入派发，都必须
 * 失败；计划被接受且其 Run 写出了文件的提案，以及 Worker 写出了文件的派发，必须通过。
 * 把这次请求声明为 information-only 的提案即使文件存在也失败。
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import type { DeliverableDiagnosis } from "../benchmark/main-agent.ts";
import type { RunRecord, RunSample } from "../benchmark/run-record.ts";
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

/** A one-step plan whose step writes the file the prompt asks for. 单步计划，其步骤写出提示词所要求的文件。 */
const WRITE_STEP = { id: "write-summary", title: "Write out/summary.md", instructions: "Write out/summary.md from the two files.", risk: "reversible_write", acceptanceCriteria: ["out/summary.md exists"], agentId: "worker", requiredCapabilities: ["research", "filesystem_write"], workerBrief: "Read README.md and notes.md in the workspace, then write out/summary.md from them." };

/** The worker's write, as a provider returns it: a relative path resolves in the sample's workspace. Worker 的写入，按 Provider 返回的样子：相对路径在样本的工作区中解析。 */
const WORKER_WRITES_SUMMARY = { tool: "write_file", arguments: { path: "out/summary.md", content: "# Summary\n\nThe project and its notes, together.\n" } };

/** A write dispatch the Kernel accepts and runs inside the turn. 一次 Kernel 接受并在回合内运行的写入派发。 */
const WRITE_DISPATCH = {
  tool: "dispatch_task",
  arguments: {
    objective: "Write out/summary.md from README.md and notes.md.",
    acceptanceCriteria: ["out/summary.md exists"],
    responsibility: "write",
    workerBrief: "Read README.md and notes.md in the workspace, then write out/summary.md from them.",
  },
};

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

/** The diagnosis the runner kept with the sample. 运行器随样本保留的诊断。 */
function diagnosis(sample: RunSample): DeliverableDiagnosis {
  const value = (sample as { deliverable?: DeliverableDiagnosis }).deliverable;
  assert.ok(value !== undefined, "a sample of a cell with a deliverable carries its diagnosis");
  return value;
}

test("a turn that only replies fails the inspect-then-deliver cell", async (t) => {
  const { code, stdout, record } = await runCell(t, { main: ["pass"], worker: [] });
  assert.equal(code, 1, stdout);
  assert.match(stdout, /inspect-then-deliver\s+native\s+1\/1 FAIL/);
  const sample = record.records[0]!;
  assert.equal(sample.passed, false);
  assert.equal(sample.runs, 0);
  assert.deepEqual(diagnosis(sample), { delivered: false, deliveredBy: [], informationOnlyProposal: false });
});

test("an accepted plan of read-only steps fails the cell: a run is not a deliverable", async (t) => {
  const { code, stdout, record } = await runCell(t, {
    main: [
      { tool: "propose_work_plan", arguments: { summary: "Read the two files", steps: READ_ONLY_STEPS, informationOnly: true } },
      "pass",
    ],
    worker: ["pass"],
  });
  assert.equal(code, 1, stdout);
  const sample = record.records[0]!;
  assert.equal(sample.passed, false);
  assert.equal(sample.runs, 1, "the Kernel accepted the plan and created the run the check must not trust");
  assert.deepEqual(sample.toolCalls, ["propose_work_plan"]);
  const seen = diagnosis(sample);
  assert.equal(seen.delivered, false, "the drained read-only run wrote nothing");
  assert.deepEqual(seen.deliveredBy, []);
  assert.equal(seen.informationOnlyProposal, true);
});

test("a scripted write dispatch that writes no file fails the cell: a dispatched write is not a delivered file", async (t) => {
  // The worker answers without calling a tool, so the run completes and the
  // file is never there. Before this the cell passed on the dispatch alone.
  // Worker 不调用工具就直接作答，因此 Run 完成了，文件却从未出现。在此之前，这一格
  // 仅凭派发就通过。
  const { code, stdout, record } = await runCell(t, {
    main: [WRITE_DISPATCH, "pass"],
    worker: ["pass"],
  });
  assert.equal(code, 1, stdout);
  const sample = record.records[0]!;
  assert.equal(sample.passed, false);
  assert.equal(sample.error, undefined, "the turn and its dispatch ran without error; only the file is missing");
  assert.equal(sample.toolCalls.includes("dispatch_task"), true);
  const seen = diagnosis(sample);
  assert.equal(seen.delivered, false);
  assert.deepEqual(seen.deliveredBy, ["dispatch"]);
  assert.equal(seen.informationOnlyProposal, false);
});

test("a proposed plan whose run writes the file passes the inspect-then-deliver cell", async (t) => {
  // The Main Agent proposes; the runner drains the queued run the way the
  // daemon would, and the worker's write lands in the sample's own copy.
  // Main Agent 提案；运行器按守护进程的方式排空排队的 Run，Worker 的写入落在样本
  // 自己的副本里。
  const { code, stdout, record } = await runCell(t, {
    main: [
      { tool: "propose_work_plan", arguments: { summary: "Read the two files, then write the summary", steps: [WRITE_STEP], deliverableStepId: "write-summary" } },
      "pass",
    ],
    worker: [WORKER_WRITES_SUMMARY, "pass"],
  });
  assert.equal(code, 0, stdout);
  assert.match(stdout, /inspect-then-deliver\s+native\s+1\/1 PASS/);
  const sample = record.records[0]!;
  assert.equal(sample.passed, true);
  assert.equal(sample.runs, 1);
  assert.equal(sample.expectation, "inspect-then-deliver");
  assert.equal(sample.toolCalls.includes("write_file"), true, "the worker's write is journaled");
  assert.deepEqual(diagnosis(sample), { delivered: true, deliveredBy: ["proposed-run"], informationOnlyProposal: false });
});

test("a write dispatch whose worker writes the file passes the cell, and the diagnosis names the dispatch", async (t) => {
  const { code, stdout, record } = await runCell(t, {
    main: [WRITE_DISPATCH, "pass"],
    worker: [WORKER_WRITES_SUMMARY, "pass"],
  });
  assert.equal(code, 0, stdout);
  const sample = record.records[0]!;
  assert.equal(sample.passed, true);
  assert.deepEqual(diagnosis(sample), { delivered: true, deliveredBy: ["dispatch"], informationOnlyProposal: false });
});

test("an informationOnly proposal fails the cell even when a file exists from elsewhere", async (t) => {
  // A write dispatch puts the file there, and the same turn then proposes a
  // read-only plan declared informationOnly: the file exists, and the
  // declaration still misreads the request.
  // 一次写入派发放了文件，同一回合又提案了一份声明 informationOnly 的只读计划：
  // 文件存在，而这项声明仍然误读了请求。
  const { code, stdout, record } = await runCell(t, {
    main: [
      WRITE_DISPATCH,
      { tool: "propose_work_plan", arguments: { summary: "Read the two files", steps: READ_ONLY_STEPS, informationOnly: true } },
      "pass",
    ],
    worker: [WORKER_WRITES_SUMMARY, "pass"],
  });
  assert.equal(code, 1, stdout);
  const sample = record.records[0]!;
  assert.equal(sample.passed, false);
  assert.deepEqual(diagnosis(sample), { delivered: true, deliveredBy: ["dispatch"], informationOnlyProposal: true });
});

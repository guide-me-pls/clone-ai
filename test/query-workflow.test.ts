import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { approveQueryRun, cancelQueryRun, rejectQueryRun, reviewQueryRun, runQuery, type QueryWorkflowOptions } from "../src/application/run-query.ts";
import type { Evidence, ExecutionAssignment, ExecutionEvent, MemoryCandidate, RuntimeAdapter, RuntimeCapabilities } from "../src/core/contracts.ts";
import { createJournalStore, SqliteJournalStore } from "../src/core/sqlite-journal.ts";
import { MemoryGovernance } from "../src/memory/memory-governance.ts";
import { MemoryPipeline } from "../src/memory/memory-pipeline.ts";
import { GovernedMemorySource, MdMemoryStore } from "../src/memory/md-memory-store.ts";
import type { PlanningInput, WorkPlanner } from "../src/planning/llm-planner.ts";
import { StaticAgentRegistry } from "../src/workers/static-worker-registry.ts";

/**
 * One worker that records every assignment it is given. It answers with the
 * evidence its risk calls for, can fail its first calls, and can be held mid-step.
 * 记录自己收到的每一次指派的 Worker。它按风险给出对应的证据，可以让最初的几次调用失败，
 * 也可以在步骤中途被挡住。
 */
class RecordingWorker implements RuntimeAdapter {
  readonly id = "worker";
  readonly providerId = "scripted";
  readonly assignments: ExecutionAssignment[] = [];
  failFirst = 0;
  /** When set, the step with this id waits for `gate` before it answers. 设置后，具有此 id 的步骤在应答前先等待 `gate`。 */
  heldStepId?: string;
  gate?: Promise<void>;
  evidenceKind: Evidence["kind"] = "artifact";

  async capabilities(): Promise<RuntimeCapabilities> {
    return {
      resume: false, cancellation: false, approvalCallback: false, parallelAssignments: true,
      work: ["direct_response", "research", "review", "drafting", "filesystem_read", "filesystem_write"],
      evidenceKinds: ["artifact", "observation", "receipt"],
    };
  }

  async *execute(input: ExecutionAssignment): AsyncIterable<ExecutionEvent> {
    this.assignments.push(input);
    if (input.step.id === this.heldStepId) await this.gate;
    if (this.failFirst > 0) {
      this.failFirst -= 1;
      yield { type: "failed", message: "the worker could not finish" };
      return;
    }
    const risk = input.workOrder?.risk ?? input.step.risk;
    const external = risk === "external_side_effect" || risk === "irreversible";
    yield { type: "progress", message: "working" };
    yield {
      type: "evidence",
      evidence: {
        kind: external ? "receipt" : this.evidenceKind,
        summary: `${input.step.id} produced its evidence.`,
        locator: `demo://${input.run.id}/${input.step.id}/${input.workOrder?.id ?? "step"}`,
      },
    };
    yield { type: "completed", summary: `${input.step.id} is done.` };
  }
}

async function home(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "clone-query-workflow-"));
  t.after(async () => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return directory;
}

/**
 * The registry is injected explicitly, so no test here reaches a provider. The
 * workspace is a directory of the test's own and never the data directory: a
 * write step is checked against a snapshot of its workspace (the default
 * workspace is the root of the disk), and an external step runs in an isolated
 * tree that is kept under the data directory and may not sit inside the owner's
 * live project.
 * 显式注入 Registry，这里没有测试会触达 Provider。工作区是测试自己的目录，绝不是数据目录：
 * 写入步骤要对照其工作区的快照来检查（默认工作区是磁盘根目录）；外部步骤运行在一棵隔离树里，
 * 那棵树存放在数据目录之下，不能位于所有者的活项目之内。
 */
function registry(worker: RuntimeAdapter, workspace: string, options: QueryWorkflowOptions = {}): QueryWorkflowOptions {
  return { agents: new StaticAgentRegistry([worker]), workspacePath: workspace, ...options };
}

/** A planner that always proposes the one step described. 总是提出所描述的那一个步骤的 planner。 */
function fixedPlanner(step: Record<string, unknown>): WorkPlanner {
  return {
    async plan(input: PlanningInput) {
      return { summary: `Answer ${input.query}`, steps: [{ id: "only", title: "Only", instructions: "Do the one thing.", risk: "read_only", acceptanceCriteria: ["done"], ...step }] };
    },
  };
}

/**
 * Whether another consumer could take the run now. Releasing a claim expires
 * its lease rather than deleting the row, so the honest probe is to try to
 * claim the run as somebody else.
 * 另一个消费者现在能否接手这个 Run。释放领取只是让租约到期而不是删除那一行，所以诚实的探针
 * 是以别的身份尝试领取它。
 */
async function claimIsFree(directory: string, runId: string): Promise<boolean> {
  const journal = createJournalStore(directory);
  try {
    return await journal.claimRun?.({ runId, ownerId: "another-consumer", leaseMs: 60_000 }) !== undefined;
  } finally {
    (journal as { close?: () => void }).close?.();
  }
}

/** Records every memory extraction the workflow starts. 记录工作流启动的每一次记忆提炼。 */
function watchExtraction(t: TestContext): string[] {
  const original = MemoryPipeline.prototype.processNext;
  const started: string[] = [];
  MemoryPipeline.prototype.processNext = async function (this: MemoryPipeline, runId: string, options?: { signal?: AbortSignal }) {
    started.push(runId);
    return original.call(this, runId, options);
  };
  t.after(() => { MemoryPipeline.prototype.processNext = original; });
  return started;
}

test("a dispatch brief reaches the worker that carries it out, in the given workspace", async (t) => {
  const directory = await home(t);
  const workspace = await home(t);
  const worker = new RecordingWorker();

  const result = await runQuery(directory, "解释这个术语", {
    kind: "query",
    // No criterion names a path: the verifier opens every path a criterion
    // promises, and this worker writes nothing to disk.
    // 验收标准里不点名路径：验证器会打开标准承诺的每个路径，而这个 Worker 不往磁盘写东西。
    payload: { source: "main-agent", responsibility: "write", workerBrief: "Write the report the owner asked for.", acceptanceCriteria: ["报告已写入"] },
  }, undefined, registry(worker, workspace));

  assert.equal(result.status, "completed");
  const assignment = worker.assignments[0]!;
  assert.equal(assignment.step.id, "local-delivery");
  // The brief is the worker's task prompt; dropping it would send the worker
  // the planner's generic objective instead.
  // 简报就是 Worker 的任务提示词；丢掉它，Worker 收到的就是 planner 的通用 objective。
  assert.equal(assignment.workOrder?.workerBrief, "Write the report the owner asked for.");
  assert.deepEqual(assignment.step.acceptanceCriteria, ["报告已写入"]);
  // The workspace the caller named is the workspace the worker is given.
  // 调用方点名的工作区就是交给 Worker 的工作区。
  assert.equal(assignment.workspacePath, workspace);
});

test("the LLM planner is told about the Main Agent's brief, and hears nothing when there is none", async (t) => {
  const seen: PlanningInput[] = [];
  const planner: WorkPlanner = {
    async plan(input) {
      seen.push(input);
      return {
        summary: "Answer directly.",
        steps: [{ id: "answer", title: "Answer", instructions: "Explain the term.", risk: "read_only", acceptanceCriteria: ["An answer exists."], agentId: "worker", requiredCapabilities: ["direct_response"] }],
      };
    },
  };

  const directory = await home(t);
  const workspace = await home(t);
  await runQuery(directory, "解释这个术语", { payload: { workerBrief: "Explain it in Chinese." } }, undefined, registry(new RecordingWorker(), workspace, { planner }));
  await runQuery(directory, "解释这个术语", {}, undefined, registry(new RecordingWorker(), workspace, { planner }));

  assert.equal(seen[0]?.workerBrief, "Explain it in Chinese.");
  assert.equal("workerBrief" in (seen[1] ?? {}), false);
});

test("the result counts the work orders that completed and carries the Kernel's verification", async (t) => {
  const directory = await home(t);
  const workspace = await home(t);
  const result = await runQuery(directory, "帮我写一封给客户的项目更新邮件草稿", {}, undefined, registry(new RecordingWorker(), workspace));

  assert.equal(result.status, "completed");
  assert.equal(result.subagentsCompleted, 1, "the one work order of the drafting step completed");
  assert.equal(result.failureReason, undefined);
  // What the Kernel checked is handed back to the caller: the companion shows
  // it, and the Main Agent reads it before it tells the owner the work is done.
  // Kernel 校验了什么会交回调用方：companion 会显示它，主 Agent 在告诉所有者工作完成之前会读它。
  assert.equal(typeof result.verification?.summary, "string");
  assert.deepEqual(result.routing, { selectedAgentId: "worker", source: "rule", usedMemoryIds: [] });
});

test("a past outcome remembered for the worker steers the routing to it", async (t) => {
  // Recall is what the router is allowed to learn from. If the workflow keeps
  // the recalled memories to itself, every request is routed as if nothing had
  // ever been recorded.
  // 路由器只能从召回里学习。如果工作流把召回的记忆留给自己，每个请求的路由都像从未记录过
  // 任何东西一样。
  const directory = await home(t);
  const workspace = await home(t);
  const store = new MdMemoryStore({ dataDirectory: directory });
  const journal = createJournalStore(directory);
  t.after(async () => {
    store.close();
    (journal as { close?: () => void }).close?.();
  });
  await journal.append({
    type: "evidence.recorded",
    runId: "run-0",
    payload: { id: "ev-0", runId: "run-0", stepId: "s", kind: "artifact", summary: "e", createdAt: new Date().toISOString() },
  });
  const candidate: MemoryCandidate = {
    id: "memory-outcome", runId: "run-0", sourceEvidenceIds: ["ev-0"],
    summary: "worker 成功解释了这个术语", confidence: "high", status: "proposed",
    createdAt: new Date().toISOString(), type: "preference",
  };
  await journal.append({ type: "memory.candidate.proposed", runId: "run-0", payload: candidate });
  await new MemoryGovernance({ journal, store }).promote(candidate);

  const result = await runQuery(directory, "解释一下这个术语是什么意思", {}, undefined, registry(new RecordingWorker(), workspace));

  assert.equal(result.status, "completed");
  assert.equal(result.routing?.source, "memory");
  // Promotion gives the memory its durable id; what matters is that the
  // router cited the one memory that was recalled.
  // 提升会赋予记忆持久的 id；关键在于路由引用的正是被召回的那一条记忆。
  assert.equal(result.routing?.usedMemoryIds.length, 1);
});

test("the owner is notified when a run stops for approval; the claim is gone once the run is over", async (t) => {
  const directory = await home(t);
  const workspace = await home(t);
  const worker = new RecordingWorker();
  const notices: Array<{ kind: string }> = [];
  const extraction = watchExtraction(t);

  const waiting = await runQuery(directory, "整理这份材料", {}, undefined, registry(worker, workspace, {
    planner: fixedPlanner({ risk: "external_side_effect", agentId: "worker", requiredCapabilities: ["research"], acceptanceCriteria: ["A receipt exists."] }),
    ownerDecisionNotifier: (notice) => { notices.push({ kind: notice.kind }); },
  }));
  assert.equal(waiting.status, "waiting_approval");
  assert.deepEqual(notices, [{ kind: "approval" }], "the owner must hear that the run is waiting for them");

  // An approval code is about one step. One issued for another step is refused
  // by name; the owner's plain approval, with no step named, is enough.
  // 审批码针对某一步。为别的步骤签发的码会被点名拒绝；所有者不点名步骤的普通批准就已足够。
  await assert.rejects(
    () => approveQueryRun(directory, waiting.runId, undefined, registry(worker, workspace), "somewhere-else"),
    /This approval was issued for step somewhere-else, but run .* is waiting on only\./,
  );
  const approved = await approveQueryRun(directory, waiting.runId, undefined, registry(worker, workspace));
  assert.equal(approved.status, "completed", approved.failureReason ?? "");
  // The claim is released when the run is over, and memory extraction starts
  // for the run that completed.
  // Run 结束后领取被释放，并为完成的 Run 启动记忆提炼。
  assert.equal(await claimIsFree(directory, waiting.runId), true);
  assert.deepEqual(extraction, [waiting.runId]);
});

test("a direct run holds its claim while it runs and releases it when it is over", async (t) => {
  const directory = await home(t);
  const workspace = await home(t);

  const result = await runQuery(directory, "解释一下这个术语是什么意思", {}, undefined, registry(new RecordingWorker(), workspace));

  assert.equal(result.status, "completed");
  assert.equal(await claimIsFree(directory, result.runId), true, "a finished run must not keep another consumer out");
});

test("a rejected approval fails the run; a run that is not waiting for an approval cannot be rejected", async (t) => {
  const directory = await home(t);
  const workspace = await home(t);
  const worker = new RecordingWorker();
  const planner = fixedPlanner({ risk: "external_side_effect", agentId: "worker", requiredCapabilities: ["research"], acceptanceCriteria: ["A receipt exists."] });
  const waiting = await runQuery(directory, "整理这份材料", {}, undefined, registry(worker, workspace, { planner }));
  assert.equal(waiting.status, "waiting_approval");

  // A rejection is a final decision by the owner, not a pause.
  // 拒绝是所有者的最终决定，不是暂停。
  const rejected = await rejectQueryRun(directory, waiting.runId);
  assert.equal(rejected.status, "failed");
  assert.equal(rejected.failureReason, "Rejected by the owner from the local companion.");
  assert.equal(await claimIsFree(directory, waiting.runId), true);

  // A run waiting for a review is waiting for a different decision.
  // 等待复核的 Run 等的是另一种决定。
  const observer = new RecordingWorker();
  observer.evidenceKind = "observation";
  const review = await runQuery(directory, "帮我写一封给客户的项目更新邮件草稿", {}, undefined, registry(observer, workspace));
  assert.equal(review.status, "waiting_review");
  await assert.rejects(() => rejectQueryRun(directory, review.runId), /is not waiting for an approval/);
  assert.equal(await claimIsFree(directory, review.runId), true);
});

test("the owner's review closes the run and releases its claim", async (t) => {
  const directory = await home(t);
  const workspace = await home(t);
  const extraction = watchExtraction(t);
  const observer = new RecordingWorker();
  observer.evidenceKind = "observation";
  const review = await runQuery(directory, "帮我写一封给客户的项目更新邮件草稿", {}, undefined, registry(observer, workspace));
  assert.equal(review.status, "waiting_review");

  const accepted = await reviewQueryRun(directory, review.runId, "accept");
  assert.equal(accepted.status, "completed");
  assert.equal(await claimIsFree(directory, review.runId), true, "a finished review must not keep its claim");
  assert.deepEqual(extraction, [review.runId]);

  const again = new RecordingWorker();
  again.evidenceKind = "observation";
  const second = await runQuery(directory, "帮我写一份季度报告草稿", {}, undefined, registry(again, workspace));
  assert.equal(second.status, "waiting_review");
  const refused = await reviewQueryRun(directory, second.runId, "reject");
  assert.equal(refused.status, "failed");
});

test("memory extraction starts for a run that completed and never for one that failed", async (t) => {
  const directory = await home(t);
  const workspace = await home(t);
  const extraction = watchExtraction(t);
  const worker = new RecordingWorker();
  worker.failFirst = 5;

  const failed = await runQuery(directory, "帮我写一封给客户的项目更新邮件草稿", {}, undefined, registry(worker, workspace));

  assert.equal(failed.status, "failed");
  assert.equal(typeof failed.failureReason, "string", "a failed run says why");
  assert.equal("failureReason" in failed, true);
  assert.deepEqual(extraction, [], "a failed run is not mined");
});

test("a direct run writes to the journal under the claim it holds", async (t) => {
  // The claim is what stops a second executor from working on the same run.
  // A write made under the claim is refused the moment the claim is lost, so
  // the run cannot go on writing next to whoever took it over. A direct run
  // that executes without naming its claim loses that fence.
  // 领取是阻止第二个执行者处理同一个 Run 的东西。在领取之下做出的写入会在领取丢失的那一刻
  // 被拒绝，因此 Run 无法与接管者并排继续写入。不指明自己领取的直连 Run 会失去这道围栏。
  const directory = await home(t);
  const workspace = await home(t);
  const owners: string[] = [];
  const original = SqliteJournalStore.prototype.appendClaimed;
  SqliteJournalStore.prototype.appendClaimed = async function (this: SqliteJournalStore, event, claim) {
    owners.push(claim.ownerId);
    return original.call(this, event, claim);
  };
  t.after(() => { SqliteJournalStore.prototype.appendClaimed = original; });

  const result = await runQuery(directory, "解释一下这个术语是什么意思", {}, undefined, registry(new RecordingWorker(), workspace));

  assert.equal(result.status, "completed");
  assert.ok(owners.length > 0, "the run's own writes go through the fenced path");
  assert.ok(owners.every((owner) => owner.startsWith("direct-")), `fenced writes were made under: ${[...new Set(owners)].join(", ")}`);
});

test("a cancelled run reports the work orders that had completed", async (t) => {
  // Cancellation is not instant: the Kernel asks the worker to stop and waits
  // for it to settle. What the owner is told is how much of the work had
  // finished, so the cancelled run's result must count the completed orders.
  // 取消不是瞬间完成的：Kernel 请 Worker 停下并等它落定。所有者被告知的是完成了多少工作，
  // 因此被取消的 Run 的结果必须统计已完成的工作单。
  const directory = await home(t);
  const workspace = await home(t);
  const worker = new RecordingWorker();
  const gate = Promise.withResolvers<void>();
  worker.heldStepId = "held";
  worker.gate = gate.promise;
  t.after(() => gate.resolve());
  const planner: WorkPlanner = {
    async plan() {
      return {
        summary: "Draft first, then wait.",
        steps: [
          {
            id: "draft-step", title: "Draft", instructions: "Write the draft.", risk: "reversible_write", acceptanceCriteria: ["draft written"],
            subagents: [{
              id: "draft", agentId: "worker", role: "maker", title: "Draft", objective: "Write the draft.",
              inputs: [{ name: "request", description: "The owner's request.", required: true }],
              requiredCapabilities: ["drafting", "filesystem_read", "filesystem_write"],
              expectedArtifacts: [{ id: "local-draft", kind: "artifact", description: "A draft.", required: true, locatorRequired: true }],
              acceptanceCriteria: ["draft written"], risk: "reversible_write",
              budget: { maxDurationMs: 600_000, maxToolCalls: 200, maxAttempts: 2 },
            }],
          },
          { id: "held", title: "Wait", instructions: "Wait here.", risk: "read_only", acceptanceCriteria: ["done"], agentId: "worker", requiredCapabilities: ["research"] },
        ],
      };
    },
  };

  const running = runQuery(directory, "写一份草稿", {}, undefined, registry(worker, workspace, { planner })).catch((error: unknown) => error);
  // The wait is on the condition, with a deadline generous enough for a
  // loaded machine: the run has a database, a memory store and a checkpoint
  // behind it.
  // 等待的是条件，期限宽到足以应付高负载的机器：这个 Run 背后有数据库、记忆库与检查点。
  for (const started = Date.now(); worker.assignments.length < 2 && Date.now() - started < 30_000; ) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(worker.assignments.length, 2, "the first work order finished and the second step is running");

  const cancelled = await cancelQueryRun(directory, worker.assignments[0]!.run.id, undefined, registry(worker, workspace));
  gate.resolve();
  await running;

  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.subagentsCompleted, 1);
});

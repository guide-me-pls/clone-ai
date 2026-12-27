import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { RunQueueConsumer } from "../src/application/run-queue.ts";
import type { ExecutionEvent, RuntimeAdapter, RuntimeCapabilities } from "../src/core/contracts.ts";
import { DefaultPolicyEngine } from "../src/core/policy.ts";
import { CloneRuntime } from "../src/core/runtime.ts";
import { SqliteJournalStore } from "../src/core/sqlite-journal.ts";
import { EvidenceVerifier } from "../src/core/verification.ts";
import { MemoryPipeline } from "../src/memory/memory-pipeline.ts";
import { StaticAgentRegistry } from "../src/workers/static-worker-registry.ts";

test("orphan recovery leaves a fresh planning run without a claim alone", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-fresh-planning-"));
  const journal = new SqliteJournalStore(join(directory, "journal.sqlite3"));
  t.after(async () => { journal.close(); await rm(directory, { recursive: true, force: true }); });
  const runtime = new CloneRuntime({ journal, policy: new DefaultPolicyEngine(), verifier: new EvidenceVerifier(), memory: new MemoryPipeline(journal) });
  const { run } = await runtime.acceptTrigger({ kind: "manual", summary: "fresh planning", payload: {} });
  assert.deepEqual(await runtime.recoverOrphanedRuns(), []);
  assert.equal(runtime.getRun(run.id).status, "planning");
});


test("orphan recovery fails a run left verifying instead of requeueing the work", async (t) => {
  // The work happened and the verdict did not; a retry would run the work
  // again for a verdict nobody can reconstruct.
  // 工作已经发生而判定没有；重跑是为了一个无人能重建的判定。
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-orphan-verifying-"));
  const journal = new SqliteJournalStore(join(directory, "journal.sqlite3"));
  t.after(async () => { journal.close(); await rm(directory, { recursive: true, force: true }); });
  const runtime = new CloneRuntime({ journal, policy: new DefaultPolicyEngine(), verifier: new EvidenceVerifier(), memory: new MemoryPipeline(journal) });
  const { run } = await runtime.acceptTrigger({ kind: "manual", summary: "died while verifying", payload: {} });
  await runtime.attachPlan(run.id, {
    summary: "Read and answer",
    steps: [{ id: "read", title: "Read", instructions: "Read the file.", risk: "read_only", acceptanceCriteria: ["answered"], agentId: "reviewer", requiredCapabilities: ["review"] }],
  });
  await journal.append({ type: "run.status_changed", taskId: run.taskId, runId: run.id, payload: { status: "verifying" } });
  await runtime.refresh();
  assert.equal(runtime.getRun(run.id).status, "verifying");

  const recovered = await runtime.recoverOrphanedRuns();

  assert.equal(recovered.length, 1);
  assert.equal(recovered[0]?.action, "failed");
  assert.match(recovered[0]?.reason ?? "", /executor died while verifying/);
  assert.equal(runtime.getRun(run.id).status, "failed");
});

test("orphan recovery leaves an aged planning run with a live claim alone", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-claimed-planning-"));
  const journal = new SqliteJournalStore(join(directory, "journal.sqlite3"));
  t.after(async () => { journal.close(); await rm(directory, { recursive: true, force: true }); });
  const runtime = new CloneRuntime({ journal, policy: new DefaultPolicyEngine(), verifier: new EvidenceVerifier(), memory: new MemoryPipeline(journal) });
  const { run } = await runtime.acceptTrigger({ kind: "manual", summary: "claimed planning", payload: {} });
  t.mock.timers.tick(16 * 60_000);
  assert.ok(await journal.claimRun({ runId: run.id, ownerId: "planner", leaseMs: 60_000 }));
  assert.deepEqual(await runtime.recoverOrphanedRuns(), []);
  assert.equal(runtime.getRun(run.id).status, "planning");
  assert.equal((await journal.readClaim(run.id))?.ownerId, "planner");
});

test("orphan recovery fails an aged planning run without a plan or live claim", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-orphan-planning-"));
  const journal = new SqliteJournalStore(join(directory, "journal.sqlite3"));
  t.after(async () => { journal.close(); await rm(directory, { recursive: true, force: true }); });
  const runtime = new CloneRuntime({ journal, policy: new DefaultPolicyEngine(), verifier: new EvidenceVerifier(), memory: new MemoryPipeline(journal) });
  const { run } = await runtime.acceptTrigger({ kind: "manual", summary: "abandoned planning", payload: {} });
  t.mock.timers.tick(16 * 60_000);
  const recovered = await runtime.recoverOrphanedRuns();
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0]?.runId, run.id);
  assert.equal(recovered[0]?.action, "failed");
  assert.match(recovered[0]?.reason ?? "", /orphaned planning/);
  assert.equal(runtime.getRun(run.id).status, "failed");
  assert.match(runtime.getRun(run.id).failureReason ?? "", /orphaned planning/);
  const reopened = new CloneRuntime({ journal, policy: new DefaultPolicyEngine(), verifier: new EvidenceVerifier(), memory: new MemoryPipeline(journal) });
  await reopened.hydrate();
  assert.equal(reopened.getRun(run.id).status, "failed");
  assert.match(reopened.getRun(run.id).failureReason ?? "", /orphaned planning/);
});

test("orphan recovery leaves an aged planning run that already has a plan alone", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-planned-planning-"));
  const journal = new SqliteJournalStore(join(directory, "journal.sqlite3"));
  t.after(async () => { journal.close(); await rm(directory, { recursive: true, force: true }); });
  const runtime = new CloneRuntime({ journal, policy: new DefaultPolicyEngine(), verifier: new EvidenceVerifier(), memory: new MemoryPipeline(journal) });
  const { run } = await runtime.acceptTrigger({ kind: "manual", summary: "planning with plan", payload: {} });
  await journal.append({ type: "plan.created", taskId: run.taskId, runId: run.id, payload: { id: "plan-1", runId: run.id, summary: "plan", steps: [], createdAt: new Date().toISOString() } });
  await runtime.refresh();
  t.mock.timers.tick(16 * 60_000);
  assert.deepEqual(await runtime.recoverOrphanedRuns(), []);
  assert.equal(runtime.getRun(run.id).status, "planning");
  assert.equal(runtime.getRun(run.id).planId, "plan-1");
});

test("planning recovery waits until strictly after the grace period and accepts an expired claim", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-planning-grace-"));
  const journal = new SqliteJournalStore(join(directory, "journal.sqlite3"));
  t.after(async () => { journal.close(); await rm(directory, { recursive: true, force: true }); });
  const runtime = new CloneRuntime({ journal, policy: new DefaultPolicyEngine(), verifier: new EvidenceVerifier(), memory: new MemoryPipeline(journal) });
  const { run } = await runtime.acceptTrigger({ kind: "manual", summary: "planning grace period", payload: {} });
  assert.ok(await journal.claimRun({ runId: run.id, ownerId: "old-planner", leaseMs: 1_000 }));
  t.mock.timers.tick(15 * 60_000);
  assert.deepEqual(await runtime.recoverOrphanedRuns(), []);
  assert.equal(runtime.getRun(run.id).status, "planning");
  t.mock.timers.tick(1);
  assert.equal((await runtime.recoverOrphanedRuns())[0]?.action, "failed");
  assert.equal(runtime.getRun(run.id).status, "failed");
});

test("planning recovery cannot overwrite a plan attached after its snapshot", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-planning-plan-race-"));
  const path = join(directory, "journal.sqlite3");
  const journal = new SqliteJournalStore(path);
  const otherJournal = new SqliteJournalStore(path);
  t.after(async () => { journal.close(); otherJournal.close(); await rm(directory, { recursive: true, force: true }); });
  const makeRuntime = (store: SqliteJournalStore): CloneRuntime => new CloneRuntime({
    journal: store, policy: new DefaultPolicyEngine(), verifier: new EvidenceVerifier(), memory: new MemoryPipeline(store),
  });
  const runtime = makeRuntime(journal);
  const { run } = await runtime.acceptTrigger({ kind: "manual", summary: "concurrent plan", payload: {} });
  const planner = makeRuntime(otherJournal);
  await planner.hydrate();
  t.mock.timers.tick(16 * 60_000);
  const original = journal.appendClaimedIfUnchanged.bind(journal);
  journal.appendClaimedIfUnchanged = async (event, claim, lastSequence) => {
    await planner.attachPlan(run.id, {
      summary: "concurrent plan",
      steps: [{ id: "s", title: "work", instructions: "work", risk: "read_only", acceptanceCriteria: ["result"], agentId: "worker", requiredCapabilities: ["review"] }],
    });
    return original(event, claim, lastSequence);
  };
  assert.deepEqual(await runtime.recoverOrphanedRuns(), []);
  await runtime.refresh();
  assert.equal(runtime.getRun(run.id).status, "queued");
  assert.ok(runtime.getRun(run.id).planId);
  assert.equal((await journal.listForRun(run.id)).some((event) => event.type === "run.status_changed" && (event.payload as { status?: string }).status === "failed"), false);
});

test("planning recovery cannot claim a run won by another owner", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-planning-claim-race-"));
  const journal = new SqliteJournalStore(join(directory, "journal.sqlite3"));
  t.after(async () => { journal.close(); await rm(directory, { recursive: true, force: true }); });
  const runtime = new CloneRuntime({ journal, policy: new DefaultPolicyEngine(), verifier: new EvidenceVerifier(), memory: new MemoryPipeline(journal) });
  const { run } = await runtime.acceptTrigger({ kind: "manual", summary: "concurrent claim", payload: {} });
  t.mock.timers.tick(16 * 60_000);
  const original = journal.claimRun.bind(journal);
  journal.claimRun = async (input) => {
    if (input.ownerId.startsWith("recovery-")) await original({ ...input, ownerId: "planner" });
    return original(input);
  };
  assert.deepEqual(await runtime.recoverOrphanedRuns(), []);
  assert.equal(runtime.getRun(run.id).status, "planning");
  assert.equal((await journal.readClaim(run.id))?.ownerId, "planner");
});

test("planning recovery skips stores without conditional fenced writes", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-planning-unsupported-"));
  const journal = new SqliteJournalStore(join(directory, "journal.sqlite3"));
  t.after(async () => { journal.close(); await rm(directory, { recursive: true, force: true }); });
  Object.defineProperty(journal, "appendClaimedIfUnchanged", { value: undefined });
  const runtime = new CloneRuntime({ journal, policy: new DefaultPolicyEngine(), verifier: new EvidenceVerifier(), memory: new MemoryPipeline(journal) });
  const { run } = await runtime.acceptTrigger({ kind: "manual", summary: "unsupported store", payload: {} });
  t.mock.timers.tick(16 * 60_000);
  assert.deepEqual(await runtime.recoverOrphanedRuns(), []);
  assert.equal(runtime.getRun(run.id).status, "planning");
  assert.equal(await journal.readClaim(run.id), undefined);
});

test("a consumer cancels its worker when lease renewal fails", { timeout: 10_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-lease-loss-"));
  const journal = new SqliteJournalStore(join(directory, "journal.sqlite3"));
  t.after(async () => { journal.close(); await rm(directory, { recursive: true, force: true }); });
  const runtime = new CloneRuntime({ journal, policy: new DefaultPolicyEngine(), verifier: new EvidenceVerifier(), memory: new MemoryPipeline(journal) });
  const { run } = await runtime.acceptTrigger({ kind: "manual", summary: "test lease loss", payload: {} });
  await runtime.attachPlan(run.id, {
    summary: "test",
    steps: [{ id: "s", title: "work", instructions: "work", risk: "read_only", acceptanceCriteria: ["result"], agentId: "worker", requiredCapabilities: ["review"] }],
  });
  let cancelled = false;
  let release!: () => void;
  let started!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  const entered = new Promise<void>((resolve) => { started = resolve; });
  const worker: RuntimeAdapter = {
    id: "worker", providerId: "fake",
    async capabilities(): Promise<RuntimeCapabilities> { return { resume: false, cancellation: true, approvalCallback: false, parallelAssignments: true, work: ["review"], evidenceKinds: ["observation"] }; },
    async *execute(): AsyncIterable<ExecutionEvent> { yield { type: "session_started", sessionId: "session-1" }; started(); await wait; yield { type: "completed", summary: "done" }; },
    async cancel() { cancelled = true; release(); },
  };
  // Renewal fails and the claim is gone (another consumer took it): the
  // worker must be cancelled. A failed renewal alone is retried by
  // re-claiming under the same owner, so the re-claim is refused here too.
  // 续期失败且领取已丢失（被别的消费者拿走）：必须取消 Worker。仅续期失败会以同一所有者
  // 重新领取，因此这里让重新领取也失败。
  journal.renewClaim = async () => false;
  const originalClaimRun = journal.claimRun.bind(journal);
  let claimCalls = 0;
  journal.claimRun = async (input) => {
    claimCalls += 1;
    return claimCalls === 1 ? originalClaimRun(input) : undefined;
  };
  const consumer = new RunQueueConsumer({ runtime, journal, leaseMs: 3_000, registry: async () => new StaticAgentRegistry([worker]) });
  await consumer.tick();
  await entered;
  for (let i = 0; i < 30 && !cancelled; i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
  if (!cancelled) release();
  await consumer.stop();
  assert.equal(cancelled, true);
  assert.equal((await journal.list()).some((event) => event.type === "verification.completed"), false);
});

test("a lapsed lease is reclaimed by the same owner instead of cancelling the worker", { timeout: 10_000 }, async (t) => {
  // The machine sleeps past the lease: renewClaim reports the lapse, but
  // nobody else took the claim, so re-claiming under the same owner keeps the
  // worker alive instead of cancelling it.
  // 机器休眠超过租约：renewClaim 报告失效，但没有别人拿走领取，同一所有者重新领取即可让
  // Worker 继续，而不是取消它。
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-lease-reclaim-"));
  const journal = new SqliteJournalStore(join(directory, "journal.sqlite3"));
  t.after(async () => { journal.close(); await rm(directory, { recursive: true, force: true }); });
  const runtime = new CloneRuntime({ journal, policy: new DefaultPolicyEngine(), verifier: new EvidenceVerifier(), memory: new MemoryPipeline(journal) });
  const { run } = await runtime.acceptTrigger({ kind: "manual", summary: "test lease reclaim", payload: {} });
  await runtime.attachPlan(run.id, {
    summary: "test",
    steps: [{ id: "s", title: "work", instructions: "work", risk: "read_only", acceptanceCriteria: ["result"], agentId: "worker", requiredCapabilities: ["review"] }],
  });
  let cancelled = false;
  let release!: () => void;
  let started!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  const entered = new Promise<void>((resolve) => { started = resolve; });
  const worker: RuntimeAdapter = {
    id: "worker", providerId: "fake",
    async capabilities(): Promise<RuntimeCapabilities> { return { resume: false, cancellation: true, approvalCallback: false, parallelAssignments: true, work: ["review"], evidenceKinds: ["observation"] }; },
    async *execute(): AsyncIterable<ExecutionEvent> { yield { type: "session_started", sessionId: "session-1" }; started(); await wait; yield { type: "evidence", evidence: { kind: "observation", summary: "done" } }; yield { type: "completed", summary: "done" }; },
    async cancel() { cancelled = true; release(); },
  };
  journal.renewClaim = async () => false;
  const consumer = new RunQueueConsumer({ runtime, journal, leaseMs: 3_000, registry: async () => new StaticAgentRegistry([worker]) });
  await consumer.tick();
  await entered;
  // One renewal interval passes; the re-claim keeps the worker running.
  // 经过一个续期间隔；重新领取让 Worker 继续运行。
  await new Promise((resolve) => setTimeout(resolve, 1_400));
  assert.equal(cancelled, false);
  release();
  await consumer.stop();
  assert.equal(runtime.getRun(run.id).status, "completed");
});

test("orphan recovery leaves a run this process is still executing alone even after its lease lapsed", { timeout: 10_000 }, async (t) => {
  // The doc_translate replay's change-docs run was failed by orphan recovery
  // after the Mac slept for 26 minutes: the lease lapsed while the executor
  // was still alive in this process.
  // doc_translate 回放的 change-docs 运行在 Mac 休眠 26 分钟后被孤儿恢复判失败：
  // 租约失效时执行者仍在本进程里活着。
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-sleep-recovery-"));
  const journal = new SqliteJournalStore(join(directory, "journal.sqlite3"));
  t.after(async () => { journal.close(); await rm(directory, { recursive: true, force: true }); });
  const runtime = new CloneRuntime({ journal, policy: new DefaultPolicyEngine(), verifier: new EvidenceVerifier(), memory: new MemoryPipeline(journal) });
  const { run } = await runtime.acceptTrigger({ kind: "manual", summary: "sleeping executor", payload: {} });
  await runtime.attachPlan(run.id, {
    summary: "test",
    steps: [{ id: "s", title: "work", instructions: "work", risk: "read_only", acceptanceCriteria: ["result"], agentId: "worker", requiredCapabilities: ["review"] }],
  });
  await journal.claimRun({ runId: run.id, ownerId: "sleepy-executor", leaseMs: 60_000 });
  let release!: () => void;
  let started!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  const entered = new Promise<void>((resolve) => { started = resolve; });
  const worker: RuntimeAdapter = {
    id: "worker", providerId: "fake",
    async capabilities(): Promise<RuntimeCapabilities> { return { resume: false, cancellation: true, approvalCallback: false, parallelAssignments: true, work: ["review"], evidenceKinds: ["observation"] }; },
    async *execute(): AsyncIterable<ExecutionEvent> { yield { type: "session_started", sessionId: "session-1" }; started(); await wait; yield { type: "completed", summary: "done" }; },
  };
  const execution = runtime.execute(run.id, new StaticAgentRegistry([worker]), { ownerId: "sleepy-executor" }).catch(() => undefined);
  await entered;
  // The machine sleeps past the lease: the claim in the journal is expired.
  // 机器休眠超过租约：journal 里的领取已经过期。
  const raw = new DatabaseSync(join(directory, "journal.sqlite3"));
  raw.prepare("UPDATE run_claims SET lease_until = ? WHERE run_id = ?").run(new Date(Date.now() - 60_000).toISOString(), run.id);
  raw.close();
  const queueRuntime = new CloneRuntime({ journal, policy: new DefaultPolicyEngine(), verifier: new EvidenceVerifier(), memory: new MemoryPipeline(journal) });
  assert.deepEqual(await queueRuntime.recoverOrphanedRuns(), [], "a run executing in this process is not orphaned");
  assert.equal(queueRuntime.getRun(run.id).status, "running");
  release();
  await execution;
});

test("orphan recovery cannot overwrite a run claimed by another executor", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-recovery-race-"));
  const journal = new SqliteJournalStore(join(directory, "journal.sqlite3"));
  t.after(async () => { journal.close(); await rm(directory, { recursive: true, force: true }); });
  const runtime = new CloneRuntime({ journal, policy: new DefaultPolicyEngine(), verifier: new EvidenceVerifier(), memory: new MemoryPipeline(journal) });
  const { run } = await runtime.acceptTrigger({ kind: "manual", summary: "recovery race", payload: {} });
  await runtime.attachPlan(run.id, {
    summary: "test",
    steps: [{ id: "s", title: "work", instructions: "work", risk: "read_only", acceptanceCriteria: ["result"], agentId: "worker", requiredCapabilities: ["review"] }],
  });
  await journal.append({ type: "run.status_changed", taskId: run.taskId, runId: run.id, payload: { status: "running", activeStepId: "s" } });
  await runtime.refresh();
  await journal.claimRun({ runId: run.id, ownerId: "old", leaseMs: 1 });
  await new Promise((resolve) => setTimeout(resolve, 10));
  const original = journal.claimRun.bind(journal);
  journal.claimRun = async (input) => {
    if (input.ownerId.startsWith("recovery-")) await original({ ...input, ownerId: "new-owner" });
    return original(input);
  };
  assert.deepEqual(await runtime.recoverOrphanedRuns(), []);
  assert.equal((await journal.list()).filter((event) => event.type === "run.status_changed" && (event.payload as { status?: string }).status === "queued").length, 1);
});

test("an interrupted worker without a replay-safety guarantee is not automatically rerun", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-unsafe-recovery-"));
  const journal = new SqliteJournalStore(join(directory, "journal.sqlite3"));
  t.after(async () => { journal.close(); await rm(directory, { recursive: true, force: true }); });
  const runtime = new CloneRuntime({ journal, policy: new DefaultPolicyEngine(), verifier: new EvidenceVerifier(), memory: new MemoryPipeline(journal) });
  const { run } = await runtime.acceptTrigger({ kind: "manual", summary: "unsafe interruption", payload: {} });
  await runtime.attachPlan(run.id, {
    summary: "test",
    steps: [{ id: "s", title: "work", instructions: "work", risk: "read_only", acceptanceCriteria: ["result"], agentId: "worker", requiredCapabilities: ["review"] }],
  });
  await journal.append({ type: "run.status_changed", taskId: run.taskId, runId: run.id, payload: { status: "running", activeStepId: "s" } });
  await journal.append({ type: "execution.started", taskId: run.taskId, runId: run.id, payload: { stepId: "s", retrySafeAfterInterruption: false } });
  await runtime.refresh();
  const recovered = await runtime.recoverOrphanedRuns();
  assert.equal(recovered[0]?.action, "failed");
  assert.match(recovered[0]?.reason ?? "", /side effect|replay|retry/i);
  assert.equal(runtime.getRun(run.id).status, "failed");
});

test("cancelling from another runtime fences a worker that finishes before its next heartbeat", { timeout: 10_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-cancel-race-"));
  const path = join(directory, "journal.sqlite3");
  const journal = new SqliteJournalStore(path);
  const otherJournal = new SqliteJournalStore(path);
  t.after(async () => { journal.close(); otherJournal.close(); await rm(directory, { recursive: true, force: true }); });
  const makeRuntime = (store: SqliteJournalStore): CloneRuntime => new CloneRuntime({
    journal: store, policy: new DefaultPolicyEngine(), verifier: new EvidenceVerifier(), memory: new MemoryPipeline(store),
  });
  const runtime = makeRuntime(journal);
  const { run } = await runtime.acceptTrigger({ kind: "manual", summary: "cancel an active worker", payload: {} });
  await runtime.attachPlan(run.id, {
    summary: "test",
    steps: [{ id: "s", title: "work", instructions: "work", risk: "read_only", acceptanceCriteria: ["result"], agentId: "worker", requiredCapabilities: ["review"] }],
  });
  let release!: () => void;
  let started!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  const entered = new Promise<void>((resolve) => { started = resolve; });
  const worker: RuntimeAdapter = {
    id: "worker", providerId: "fake",
    async capabilities(): Promise<RuntimeCapabilities> { return { resume: false, cancellation: false, approvalCallback: false, parallelAssignments: true, work: ["review"], evidenceKinds: ["observation"] }; },
    async *execute(): AsyncIterable<ExecutionEvent> {
      yield { type: "session_started", sessionId: "session-1" };
      started();
      await wait;
      yield { type: "evidence", evidence: { kind: "observation", summary: "finished after cancellation" } };
      yield { type: "completed", summary: "done" };
    },
  };
  const consumer = new RunQueueConsumer({ runtime, journal, leaseMs: 60_000, registry: async () => new StaticAgentRegistry([worker]) });
  await consumer.tick();
  await entered;
  const other = makeRuntime(otherJournal);
  await other.cancel(run.id, new StaticAgentRegistry([]));
  release();
  await consumer.stop();
  const events = await journal.list();
  const cancellation = events.findIndex((event) => event.type === "run.status_changed" && (event.payload as { status?: string }).status === "cancelled");
  assert.ok(cancellation >= 0);
  assert.equal(events.slice(cancellation + 1).some((event) => event.runId === run.id), false);
  await other.refresh();
  assert.equal(other.getRun(run.id).status, "cancelled");
});

test("cross-runtime cancellation asks the active worker to stop", { timeout: 10_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-cancel-signal-"));
  const path = join(directory, "journal.sqlite3");
  const journal = new SqliteJournalStore(path);
  const otherJournal = new SqliteJournalStore(path);
  t.after(async () => { journal.close(); otherJournal.close(); await rm(directory, { recursive: true, force: true }); });
  const makeRuntime = (store: SqliteJournalStore): CloneRuntime => new CloneRuntime({
    journal: store, policy: new DefaultPolicyEngine(), verifier: new EvidenceVerifier(), memory: new MemoryPipeline(store),
  });
  const runtime = makeRuntime(journal);
  const { run } = await runtime.acceptTrigger({ kind: "manual", summary: "stop an active worker", payload: {} });
  await runtime.attachPlan(run.id, {
    summary: "test",
    steps: [{ id: "s", title: "work", instructions: "work", risk: "read_only", acceptanceCriteria: ["result"], agentId: "worker", requiredCapabilities: ["review"] }],
  });
  let release!: () => void;
  let started!: () => void;
  let cancelled = false;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  const entered = new Promise<void>((resolve) => { started = resolve; });
  const worker: RuntimeAdapter = {
    id: "worker", providerId: "fake",
    async capabilities(): Promise<RuntimeCapabilities> { return { resume: false, cancellation: true, approvalCallback: false, parallelAssignments: true, work: ["review"], evidenceKinds: ["observation"] }; },
    async *execute(): AsyncIterable<ExecutionEvent> { yield { type: "session_started", sessionId: "session-1" }; started(); await wait; },
    async cancel() { cancelled = true; release(); },
  };
  const consumer = new RunQueueConsumer({ runtime, journal, leaseMs: 3_000, registry: async () => new StaticAgentRegistry([worker]) });
  await consumer.tick();
  await entered;
  await makeRuntime(otherJournal).cancel(run.id, new StaticAgentRegistry([]));
  for (let i = 0; i < 30 && !cancelled; i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
  if (!cancelled) release();
  await consumer.stop();
  assert.equal(cancelled, true);
});

test("cancelling during planning cannot be overwritten by a stale plan", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-cancel-planning-"));
  const path = join(directory, "journal.sqlite3");
  const journal = new SqliteJournalStore(path);
  const otherJournal = new SqliteJournalStore(path);
  t.after(async () => { journal.close(); otherJournal.close(); await rm(directory, { recursive: true, force: true }); });
  const makeRuntime = (store: SqliteJournalStore): CloneRuntime => new CloneRuntime({
    journal: store, policy: new DefaultPolicyEngine(), verifier: new EvidenceVerifier(), memory: new MemoryPipeline(store),
  });
  const planner = makeRuntime(journal);
  const { run } = await planner.acceptTrigger({ kind: "manual", summary: "cancel during planning", payload: {} });
  const other = makeRuntime(otherJournal);
  await other.cancel(run.id, new StaticAgentRegistry([]));
  await assert.rejects(planner.attachPlan(run.id, {
    summary: "stale plan",
    steps: [{ id: "s", title: "work", instructions: "work", risk: "read_only", acceptanceCriteria: ["result"], agentId: "worker", requiredCapabilities: ["review"] }],
  }), /status|cancel/i);
  await assert.rejects(planner.failRun(run.id, "stale planning failure"), /status|cancel/i);
  await other.refresh();
  assert.equal(other.getRun(run.id).status, "cancelled");
  assert.equal((await journal.list()).some((event) => event.runId === run.id && event.type === "plan.created"), false);
});

test("cancelling during verification leaves a replayable cancelled run", { timeout: 10_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-cancel-verification-"));
  const path = join(directory, "journal.sqlite3");
  const journal = new SqliteJournalStore(path);
  const otherJournal = new SqliteJournalStore(path);
  t.after(async () => { journal.close(); otherJournal.close(); await rm(directory, { recursive: true, force: true }); });
  let release!: () => void;
  let started!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  const entered = new Promise<void>((resolve) => { started = resolve; });
  const runtime = new CloneRuntime({
    journal, policy: new DefaultPolicyEngine(), memory: new MemoryPipeline(journal),
    verifier: { async verify(input) { started(); await wait; return { runId: input.run.id, passed: true, summary: "done", checkedEvidenceIds: [], createdAt: new Date().toISOString() }; } },
  });
  const other = new CloneRuntime({ journal: otherJournal, policy: new DefaultPolicyEngine(), verifier: new EvidenceVerifier(), memory: new MemoryPipeline(otherJournal) });
  const { run } = await runtime.acceptTrigger({ kind: "manual", summary: "cancel verification", payload: {} });
  await runtime.attachPlan(run.id, {
    summary: "test",
    steps: [{ id: "s", title: "work", instructions: "work", risk: "read_only", acceptanceCriteria: ["result"], agentId: "worker", requiredCapabilities: ["review"] }],
  });
  const worker: RuntimeAdapter = {
    id: "worker", providerId: "fake",
    async capabilities(): Promise<RuntimeCapabilities> { return { resume: false, cancellation: false, approvalCallback: false, parallelAssignments: true, work: ["review"], evidenceKinds: ["observation"] }; },
    async *execute(): AsyncIterable<ExecutionEvent> { yield { type: "evidence", evidence: { kind: "observation", summary: "done" } }; yield { type: "completed", summary: "done" }; },
  };
  const consumer = new RunQueueConsumer({ runtime, journal, leaseMs: 60_000, registry: async () => new StaticAgentRegistry([worker]) });
  await consumer.tick();
  await entered;
  await other.refresh();
  assert.equal(other.getRun(run.id).status, "verifying");
  assert.equal((await other.cancel(run.id, new StaticAgentRegistry([]))).status, "cancelled");
  release();
  await consumer.stop();
  await other.refresh();
  assert.equal(other.getRun(run.id).status, "cancelled");
  assert.equal((await journal.list()).some((event) => event.runId === run.id && event.type === "verification.completed"), false);
});

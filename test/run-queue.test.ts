import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { RunQueueConsumer } from "../src/application/run-queue.ts";
import { GovernedMemorySource, MdMemoryStore } from "../src/memory/md-memory-store.ts";
import { MemoryGovernance } from "../src/memory/memory-governance.ts";
import { JsonlJournalStore } from "../src/core/journal.ts";
import { DefaultPolicyEngine } from "../src/core/policy.ts";
import { CloneRuntime } from "../src/core/runtime.ts";
import { EvidenceVerifier } from "../src/core/verification.ts";
import { MemoryPipeline } from "../src/memory/memory-pipeline.ts";
import { StaticAgentRegistry } from "../src/workers/static-worker-registry.ts";
import type { ExecutionAssignment, ExecutionEvent, MemoryCandidate, RuntimeAdapter, RuntimeCapabilities } from "../src/core/contracts.ts";

class ScriptedWorker implements RuntimeAdapter {
  readonly id = "worker";
  readonly providerId = "scripted";
  calls = 0;

  async capabilities(): Promise<RuntimeCapabilities> {
    return { resume: false, cancellation: false, approvalCallback: false, parallelAssignments: true, work: ["research"], evidenceKinds: ["artifact"] };
  }

  async *execute(_input: ExecutionAssignment): AsyncIterable<ExecutionEvent> {
    this.calls += 1;
    yield { type: "evidence", evidence: { kind: "artifact", summary: "did the work", locator: "out/result.md" } };
    yield { type: "completed", summary: "done" };
  }
}

async function kernel(t: TestContext): Promise<{ runtime: CloneRuntime; journal: JsonlJournalStore; directory: string }> {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-queue-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const journal = new JsonlJournalStore(join(directory, "journal.jsonl"));
  const runtime = new CloneRuntime({
    journal,
    policy: new DefaultPolicyEngine(),
    verifier: new EvidenceVerifier(),
    memory: new MemoryPipeline(journal),
  });
  await runtime.hydrate();
  return { runtime, journal, directory };
}

test("a queued run is executed by the consumer, not left claiming progress", async (t) => {
  const { runtime } = await kernel(t);
  const { run } = await runtime.acceptTrigger({ kind: "query", summary: "Do the work", payload: {} });
  await runtime.attachPlan(run.id, {
    summary: "One step",
    steps: [{
      id: "s1", title: "Work", instructions: "Do it", risk: "read_only",
      acceptanceCriteria: ["done"], agentId: "worker", requiredCapabilities: ["research"],
    }],
  });
  assert.equal(runtime.getRun(run.id).status, "queued", "the plan is accepted but nothing has run yet");

  const worker = new ScriptedWorker();
  const consumer = new RunQueueConsumer({
    runtime,
    registry: async () => new StaticAgentRegistry([worker]),
  });
  const started = await consumer.tick();
  assert.deepEqual(started, [run.id]);

  // The consumer dispatches asynchronously; wait for the run to settle.
  // 消费者异步派发；等待 Run 落定。
  for (let attempt = 0; attempt < 50 && runtime.getRun(run.id).status !== "completed"; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(runtime.getRun(run.id).status, "completed");
  assert.equal(worker.calls, 1);
});

test("the consumer never double-dispatches a run and leaves approvals alone", async (t) => {
  const { runtime } = await kernel(t);
  const { run } = await runtime.acceptTrigger({ kind: "query", summary: "External work", payload: {} });
  await runtime.attachPlan(run.id, {
    summary: "Needs approval",
    steps: [{
      id: "s1", title: "Send", instructions: "Send it", risk: "external_side_effect",
      acceptanceCriteria: ["receipt"], agentId: "worker", requiredCapabilities: ["research"],
    }],
  });

  const worker = new ScriptedWorker();
  const consumer = new RunQueueConsumer({ runtime, registry: async () => new StaticAgentRegistry([worker]) });
  await consumer.tick();
  for (let attempt = 0; attempt < 50 && runtime.getRun(run.id).status === "queued"; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  // Policy stops external work at approval; the consumer must not push past it.
  // 策略在审批处拦住外部工作；消费者不得越过它。
  assert.equal(runtime.getRun(run.id).status, "waiting_approval");

  const second = await consumer.tick();
  assert.deepEqual(second, [], "a run waiting for approval is not queued work");
});

test("recall serves promoted memories only, never raw candidates", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-recall-"));
  const store = new MdMemoryStore({ dataDirectory: directory });
  const journal = new JsonlJournalStore(join(directory, "journal.jsonl"));
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const governance = new MemoryGovernance({ journal, store });
  const source = new GovernedMemorySource(directory, 4, journal);

  // A mined candidate exists in the journal but was never promoted.
  // 一条提炼出的候选存在于 Journal，但从未被提升。
  await journal.append({
    type: "evidence.recorded",
    runId: "run-1",
    payload: { id: "ev-1", runId: "run-1", stepId: "s", kind: "artifact", summary: "e", createdAt: new Date().toISOString() },
  });
  const candidate: MemoryCandidate = {
    id: "c-1", runId: "run-1", sourceEvidenceIds: ["ev-1"],
    summary: "候选：发布前必须完成风险评审", confidence: "high", status: "proposed",
    createdAt: new Date().toISOString(), type: "preference",
  };
  await journal.append({ type: "memory.candidate.proposed", runId: "run-1", payload: candidate });

  assert.deepEqual(await source.recall("发布 风险 评审", "run-2"), [], "an unpromoted candidate must not reach a worker");

  // After the owner promotes it, recall serves it.
  // 所有者提升之后，召回才会提供它。
  await governance.promote(candidate);
  const matches = await source.recall("发布 风险 评审", "run-2");
  assert.equal(matches.length, 1);
  assert.match(matches[0]!.memory.summary, /风险评审/);
});

test("work created by another process is picked up after a refresh", async (t) => {
  // The Main Agent proposes through its own Runtime instance; the consumer runs
  // on a different one. Without replaying the journal the consumer would never
  // see the run — the GUI would claim progress while nothing executed.
  // Main Agent 通过它自己的 Runtime 实例提案；消费者跑在另一个实例上。不重放 Journal
  // 的话，消费者永远看不到这个 Run——GUI 会宣称正在推进，而实际什么都没执行。
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-cross-"));
  let consumer: RunQueueConsumer | undefined;
  t.after(async () => {
    // The consumer dispatches in the background, and the body below returns as
    // soon as the worker was called, not when the run settled. Removing the
    // directory first let a journal append land after the removal had begun,
    // and `rmdir` failed with ENOTEMPTY (5 of 276 runs at a load of 250-320).
    // `stop()` waits for the run still in flight; after it nothing writes.
    // 消费者在后台派发，而下面的测试体在 worker 被调用后就返回，并不等 Run 落定。先删目录会让
    // 一次 journal 追加落在删除开始之后，`rmdir` 随即以 ENOTEMPTY 失败（负载 250–320 时 276 次
    // 里 5 次）。`stop()` 等待仍在进行中的 Run；在它之后没有任何写入。
    await consumer?.stop();
    await rm(directory, { recursive: true, force: true });
  });
  const journalPath = join(directory, "journal.jsonl");

  const proposer = new CloneRuntime({
    journal: new JsonlJournalStore(journalPath),
    policy: new DefaultPolicyEngine(),
    verifier: new EvidenceVerifier(),
    memory: new MemoryPipeline(new JsonlJournalStore(journalPath)),
  });
  await proposer.hydrate();

  const consumerRuntime = new CloneRuntime({
    journal: new JsonlJournalStore(journalPath),
    policy: new DefaultPolicyEngine(),
    verifier: new EvidenceVerifier(),
    memory: new MemoryPipeline(new JsonlJournalStore(journalPath)),
  });
  await consumerRuntime.hydrate();
  assert.equal(consumerRuntime.listRuns().length, 0, "the consumer starts with an empty projection");

  const { run } = await proposer.acceptTrigger({ kind: "query", summary: "Cross-process work", payload: {} });
  await proposer.attachPlan(run.id, {
    summary: "One step",
    steps: [{
      id: "s1", title: "Work", instructions: "Do it", risk: "read_only",
      acceptanceCriteria: ["done"], agentId: "worker", requiredCapabilities: ["research"],
    }],
  });

  const worker = new ScriptedWorker();
  consumer = new RunQueueConsumer({ runtime: consumerRuntime, registry: async () => new StaticAgentRegistry([worker]) });
  const started = await consumer.tick();

  assert.deepEqual(started, [run.id], "the consumer must see work created elsewhere");
  for (let attempt = 0; attempt < 50 && worker.calls === 0; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(worker.calls, 1);
});

test("a settled run is reported once, so the conversation hears about background work", async (t) => {
  const { runtime } = await kernel(t);
  const { run } = await runtime.acceptTrigger({ kind: "query", summary: "Do the work", payload: {} });
  await runtime.attachPlan(run.id, {
    summary: "One step",
    steps: [{ id: "s1", title: "Work", instructions: "Do it", risk: "read_only", acceptanceCriteria: ["done"], agentId: "worker", requiredCapabilities: ["research"] }],
  });
  const settled: string[] = [];
  const consumer = new RunQueueConsumer({
    runtime,
    registry: async () => new StaticAgentRegistry([new ScriptedWorker()]),
    onSettled: (runId) => { settled.push(runId); },
  });
  await consumer.tick();
  for (let attempt = 0; attempt < 50 && settled.length === 0; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.deepEqual(settled, [run.id]);
});

/** One queued run with a single read-only step. 一个带单个只读步骤的排队 Run。 */
async function queuedRun(runtime: CloneRuntime, summary: string): Promise<string> {
  const { run } = await runtime.acceptTrigger({ kind: "query", summary, payload: {} });
  await runtime.attachPlan(run.id, {
    summary: "One step",
    steps: [{ id: "s1", title: "Work", instructions: "Do it", risk: "read_only", acceptanceCriteria: ["done"], agentId: "worker", requiredCapabilities: ["research"] }],
  });
  return run.id;
}

/**
 * Waits until the run leaves its current status, or gives up after a long
 * deadline. The wait is on the condition, and the deadline is generous on
 * purpose: a loaded machine can take seconds for a run that takes
 * milliseconds on a quiet one, and a false failure here would blame the code.
 * 等 Run 离开当前状态，或过了很宽的期限后放弃。等待的是条件，期限刻意给得很宽：负载很高的机器上，
 * 安静时只需几毫秒的 Run 可能要几秒，这里的假失败会把责任错加到代码上。
 */
const SETTLE_DEADLINE_MS = 30_000;
async function settle(runtime: CloneRuntime, runId: string, done = (status: string): boolean => status === "completed"): Promise<string> {
  const started = Date.now();
  while (!done(runtime.getRun(runId).status) && Date.now() - started < SETTLE_DEADLINE_MS) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return runtime.getRun(runId).status;
}

test("a started consumer scans by itself and keeps scanning until it is stopped", async (t) => {
  // start() is what the daemon calls. The first scan happens at once, without
  // a manual tick, and a scan that finished clears the way for the next one:
  // a consumer stuck on "scan in progress" would run one piece of work and no
  // more. stop() is only reached after both facts are established.
  // 守护进程调用的是 start()。第一次扫描立即发生，不需要手工 tick；一次结束的扫描要为下一次
  // 让路：卡在"扫描进行中"的消费者只会跑一件工作，然后再也不跑。两个事实都成立之后才走到 stop()。
  const { runtime } = await kernel(t);
  const first = await queuedRun(runtime, "First piece of work");
  const worker = new ScriptedWorker();
  const consumer = new RunQueueConsumer({
    runtime,
    registry: async () => new StaticAgentRegistry([worker]),
    // A long interval leaves the immediate scan as the only one this test
    // observes, so a second scanner could not hide behind the first.
    // 很长的间隔使立即执行的那次扫描成为本测试观察到的唯一一次，第二个扫描器无从藏在其后。
    intervalMs: 1_000_000_000,
  });

  consumer.start();
  consumer.start();
  assert.equal(await settle(runtime, first), "completed", "a started consumer must run queued work without a manual tick");
  assert.equal(worker.calls, 1);

  // The scan is over, so a later tick is not turned away as a scan in progress.
  // 扫描已经结束，因此之后的 tick 不会被视为"扫描进行中"而被拒绝。
  const second = await queuedRun(runtime, "Second piece of work");
  assert.deepEqual(await consumer.tick(), [second]);
  assert.equal(await settle(runtime, second), "completed");
  assert.equal(worker.calls, 2);

  await consumer.stop();
});

test("a stopped consumer takes no new work, and can be started again", async (t) => {
  const { runtime } = await kernel(t);
  const worker = new ScriptedWorker();
  const consumer = new RunQueueConsumer({ runtime, registry: async () => new StaticAgentRegistry([worker]), intervalMs: 1_000_000_000 });

  // Running is established first, for more than one piece of work; stopping
  // is only meaningful from there, and it is only reached when the consumer
  // was healthy (a consumer that cannot stop would otherwise wait forever).
  // 先确认它在运行，而且跑了不止一件工作；只有从此出发"停止"才有意义，并且只有在消费者
  // 健康时才走到它（否则一个停不下来的消费者会永远等下去）。
  const first = await queuedRun(runtime, "Started work");
  consumer.start();
  assert.equal(await settle(runtime, first), "completed");
  const second = await queuedRun(runtime, "Still running");
  assert.deepEqual(await consumer.tick(), [second]);
  assert.equal(await settle(runtime, second), "completed");
  assert.equal(worker.calls, 2);
  await consumer.stop();

  // Stopped: work that arrives later is left alone, even by a manual tick.
  // 停止之后：后来到达的工作不会被接手，即使有人手工调用 tick。
  const late = await queuedRun(runtime, "Arrived after stop");
  assert.deepEqual(await consumer.tick(), []);
  assert.equal(worker.calls, 2);
  assert.equal(runtime.getRun(late).status, "queued");

  // Started again: the same queued work runs, once.
  // 重新启动之后：同一份排队的工作会执行，且只执行一次。
  consumer.start();
  assert.equal(await settle(runtime, late), "completed", "a consumer that was stopped must scan again once started");
  assert.equal(worker.calls, 3);
  await consumer.stop();
});

test("a consumer keeps taking work that arrives after its first scan", async (t) => {
  const { runtime } = await kernel(t);
  const worker = new ScriptedWorker();
  const consumer = new RunQueueConsumer({ runtime, registry: async () => new StaticAgentRegistry([worker]) });

  assert.deepEqual(await consumer.tick(), [], "nothing is queued yet");
  const { run } = await runtime.acceptTrigger({ kind: "query", summary: "Later work", payload: {} });
  await runtime.attachPlan(run.id, {
    summary: "One step",
    steps: [{ id: "s1", title: "Work", instructions: "Do it", risk: "read_only", acceptanceCriteria: ["done"], agentId: "worker", requiredCapabilities: ["research"] }],
  });
  assert.deepEqual(await consumer.tick(), [run.id]);
  for (let attempt = 0; attempt < 50 && runtime.getRun(run.id).status !== "completed"; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(runtime.getRun(run.id).status, "completed");
  assert.equal(worker.calls, 1);
});

test("two scans at the same moment dispatch a run once", async (t) => {
  // The interval and a manual tick can overlap. The in-progress guard is what
  // keeps the second one from dispatching the same run again.
  // 定时扫描与手工 tick 可能重叠。进行中的标记让第二次不会再次派发同一个 Run。
  const { runtime } = await kernel(t);
  const { run } = await runtime.acceptTrigger({ kind: "query", summary: "Do the work", payload: {} });
  await runtime.attachPlan(run.id, {
    summary: "One step",
    steps: [{ id: "s1", title: "Work", instructions: "Do it", risk: "read_only", acceptanceCriteria: ["done"], agentId: "worker", requiredCapabilities: ["research"] }],
  });
  const worker = new ScriptedWorker();
  const consumer = new RunQueueConsumer({ runtime, registry: async () => new StaticAgentRegistry([worker]) });

  const scans = await Promise.all([consumer.tick(), consumer.tick(), consumer.tick()]);
  for (let attempt = 0; attempt < 50 && runtime.getRun(run.id).status !== "completed"; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.deepEqual(scans.flat().sort(), [run.id]);
  assert.equal(worker.calls, 1);
});

test("a claim that throws stops the dispatch and is reported", async (t) => {
  // The claim is what stops a second process from running the same work. A
  // claim that fails is not a claim that was made: the run is left queued and
  // the error reaches the daemon's log.
  // 领取是阻止第二个进程执行同一份工作的东西。失败的领取不等于领取成功：Run 留在队列里，
  // 错误进入守护进程的日志。
  const { runtime, directory } = await kernel(t);
  const { run } = await runtime.acceptTrigger({ kind: "query", summary: "Do the work", payload: {} });
  await runtime.attachPlan(run.id, {
    summary: "One step",
    steps: [{ id: "s1", title: "Work", instructions: "Do it", risk: "read_only", acceptanceCriteria: ["done"], agentId: "worker", requiredCapabilities: ["research"] }],
  });
  const worker = new ScriptedWorker();
  const errors: Array<{ runId: string; error: unknown }> = [];
  // The JSONL journal has no claim of its own; this one refuses every claim.
  // JSONL journal 自己没有领取；这一个拒绝每一次领取。
  const broken = Object.assign(new JsonlJournalStore(join(directory, "claims.jsonl")), {
    claimRun: async (): Promise<undefined> => { throw new Error("database is locked"); },
  });
  const consumer = new RunQueueConsumer({
    runtime,
    journal: broken,
    registry: async () => new StaticAgentRegistry([worker]),
    onError: (runId, error) => { errors.push({ runId, error }); },
  });

  assert.deepEqual(await consumer.tick(), []);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(worker.calls, 0, "a run whose claim failed must not be dispatched");
  assert.equal(runtime.getRun(run.id).status, "queued");
  assert.equal(errors.length, 1);
  assert.equal(errors[0]?.runId, run.id);
  assert.match(String((errors[0]?.error as Error).message), /database is locked/);
});

test("restarting a consumer does not leave the old scanner running", async (t) => {
  // stop() is followed by start() when the daemon reconfigures itself. Each
  // start must be the only scanner: a leaked one doubles the scanning and,
  // with it, the database traffic, for as long as the daemon lives.
  // 守护进程重新配置时会先 stop() 再 start()。每次 start() 都必须是唯一的扫描器：泄漏的扫描器会让
  // 扫描——以及随之而来的数据库流量——翻倍，直到守护进程退出。
  const { runtime } = await kernel(t);
  const first = await queuedRun(runtime, "Probe: the consumer is healthy");
  // The scanner's clock is driven by hand, so the count does not depend on
  // how busy the machine is. Scans are counted, because with nothing queued a
  // scan does nothing else visible.
  // 扫描器的时钟由手工驱动，因此计数不取决于机器有多忙。这里统计扫描次数，因为没有排队工作时
  // 一次扫描没有别的可见痕迹。
  t.mock.timers.enable({ apis: ["setInterval"] });
  const consumer = new RunQueueConsumer({ runtime, registry: async () => new StaticAgentRegistry([new ScriptedWorker()]), intervalMs: 25 });
  const scans: number[] = [];
  const tick = consumer.tick.bind(consumer);
  consumer.tick = async () => { scans.push(1); return tick(); };
  // What one interval period is worth once the immediate scan is out of the way.
  // 排除立即执行的那次扫描之后，一个间隔内的扫描次数。
  const scansPerPeriod = async (): Promise<number> => {
    const before = scans.length;
    t.mock.timers.tick(25);
    await new Promise((resolve) => setImmediate(resolve));
    return scans.length - before;
  };

  // Work is only queued while no scan is in flight: a scan refreshes the
  // projection, and a trigger recorded under that refresh is not what the
  // runtime then looks up.
  // 只在没有扫描进行时才排队工作：扫描会刷新投影，而在这次刷新之下记录的触发不是运行时随后
  // 查到的那个。
  consumer.start();
  // The consumer ran the queued work by itself and takes the next piece from a
  // manual tick, so it is healthy; stop() is only ever called on a consumer
  // that got this far.
  // 消费者自己运行了排队的工作，并从手工 tick 接走下一件，所以它是健康的；stop() 只在走到这一步
  // 之后才被调用。
  assert.equal(await settle(runtime, first), "completed", "a started consumer must run queued work without a manual tick");
  const second = await queuedRun(runtime, "Taken from a manual tick");
  assert.deepEqual(await consumer.tick(), [second]);
  assert.equal(await settle(runtime, second), "completed");
  assert.equal(await scansPerPeriod(), 1, "one scanner after the first start");
  await consumer.stop();

  const third = await queuedRun(runtime, "Arrived between the stop and the restart");
  consumer.start();
  assert.equal(await settle(runtime, third), "completed", "a consumer that was stopped must scan again once started");
  assert.equal(await scansPerPeriod(), 1, "still one scanner after a restart: the stopped one must be gone");
  await consumer.stop();
  assert.equal(await scansPerPeriod(), 0, "nothing scans once the consumer is stopped");
});

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { runQuery } from "../src/application/run-query.ts";
import { createJournalStore, SqliteJournalStore } from "../src/core/sqlite-journal.ts";
import { createRuntimeAssembly } from "../src/core/runtime-factory.ts";
import { defaultWorkerProfiles } from "../src/config/worker-settings.ts";
import { createScriptedAgentRegistry, ScriptedExecutionAdapter } from "./fixtures/scripted-adapter.ts";
import { StaticAgentRegistry } from "../src/workers/static-worker-registry.ts";
import { workspaceExecutionLock } from "../src/core/workspace-lock.ts";

/**
 * Reads the journal through the same seam the writers use.
 *
 * Hardcoding one backend here would make the assertion depend on storage
 * configuration rather than on behaviour: the moment the daemon defaults to
 * SQLite, a JSONL reader sees an empty history and the test fails while the
 * product is fine.
 *
 * 通过与写入端相同的 seam 读取 Journal。
 *
 * 在这里写死某一种后端，会让断言依赖于存储配置而非行为：一旦 Daemon 默认改用
 * SQLite，JSONL 读取器就会看到空历史，于是产品正常而测试失败。
 */
async function journalEvents(dataDirectory: string) {
  const journal = createJournalStore(dataDirectory);
  try {
    return await journal.list();
  } finally {
    (journal as { close?: () => void }).close?.();
  }
}

async function home(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "clone-routing-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  return directory;
}

test("an explicit request reaches the worker the owner named", async (t) => {
  const dataDirectory = await home(t);

  const result = await runQuery(
    dataDirectory,
    "请让 worker 复核这份材料",
    {},
    undefined,
    { agents: createScriptedAgentRegistry(), workspacePath: dataDirectory },
  );

  assert.equal(result.status, "completed");
  assert.equal(result.routing?.selectedAgentId, "worker");
  assert.equal(result.routing?.source, "explicit");
});

test("a direct query never dispatches after another executor rejects its claim", async (t) => {
  const dataDirectory = await home(t);
  const original = SqliteJournalStore.prototype.claimRun;
  let rejected = 0;
  SqliteJournalStore.prototype.claimRun = async function (input) {
    if (input.ownerId.startsWith("direct-")) {
      rejected += 1;
      return undefined;
    }
    return original.call(this, input);
  };
  t.after(() => { SqliteJournalStore.prototype.claimRun = original; });

  const result = await runQuery(dataDirectory, "请让 worker 复核这份材料", {}, undefined, {
    agents: createScriptedAgentRegistry(), workspacePath: dataDirectory,
  });
  const events = await journalEvents(dataDirectory);
  assert.equal(rejected, 1);
  assert.equal(result.status, "queued");
  assert.equal(events.some((event) => event.type === "execution.started" || event.type === "subagent.dispatched"), false);
});

test("a direct query rechecks a run that another executor completed before its claim", async (t) => {
  const dataDirectory = await home(t);
  const agents = createScriptedAgentRegistry();
  const original = SqliteJournalStore.prototype.claimRun;
  let interrupted = false;
  SqliteJournalStore.prototype.claimRun = async function (input) {
    if (input.ownerId.startsWith("direct-") && !interrupted) {
      interrupted = true;
      const competingOwner = "other-consumer";
      assert.ok(await original.call(this, { ...input, ownerId: competingOwner }));
      const other = await createRuntimeAssembly({ dataDirectory, workspacePath: dataDirectory });
      try {
        assert.equal((await other.runtime.execute(input.runId, agents)).status, "completed");
      } finally {
        other.close();
        await this.releaseClaim({ runId: input.runId, ownerId: competingOwner });
      }
    }
    return original.call(this, input);
  };
  t.after(() => { SqliteJournalStore.prototype.claimRun = original; });

  const result = await runQuery(dataDirectory, "请让 evidence-reviewer 复核这份材料", {}, undefined, {
    agents, workspacePath: dataDirectory,
  });
  const events = await journalEvents(dataDirectory);
  assert.equal(result.status, "completed");
  assert.equal(events.filter((event) => event.type === "execution.started" || event.type === "subagent.dispatched").length, 1);
});

test("a named worker that cannot run blocks the query instead of substituting", async (t) => {
  const dataDirectory = await home(t);
  // Another executor exists in the registry, but the owner named the worker
  // and that worker is not installed; nothing may stand in for it.
  // Registry 里有另一个执行者，但所有者点名的是 worker，而它没有安装；不得顶替。
  const onlyResearcher = new StaticAgentRegistry([
    new ScriptedExecutionAdapter("context-researcher", "demo", ["research", "filesystem_read"]),
  ]);

  const result = await runQuery(
    dataDirectory,
    "请使用 worker 复核这份材料",
    {},
    undefined,
    { agents: onlyResearcher, workspacePath: dataDirectory },
  );

  assert.equal(result.status, "blocked");
  assert.equal(result.blocked?.code, "REQUESTED_AGENT_UNAVAILABLE");
  assert.equal(result.blocked?.requestedAgentId, "worker");
  // The available worker was never used as a stand-in.
  // 可用的那个 Worker 从未被拿来顶替。
  assert.equal(result.routing, undefined);
  assert.equal(result.subagentsCompleted, 0);
});

test("a blocked query is journaled and its run is closed, not left planning", async (t) => {
  const dataDirectory = await home(t);
  const empty = new StaticAgentRegistry([]);

  const result = await runQuery(
    dataDirectory,
    "请使用 worker 写一份报告",
    {},
    undefined,
    { agents: empty, workspacePath: dataDirectory },
  );
  assert.equal(result.status, "blocked");

  const events = await journalEvents(dataDirectory);
  const blocked = events.find((event) => event.type === "dispatch.blocked");
  assert.ok(blocked, "the refusal must be auditable");
  assert.equal((blocked.payload as { requestedAgentId?: string }).requestedAgentId, "worker");

  // A refused run must not linger as if it were still being planned.
  // 被拒绝的 Run 不能滞留成"仍在规划中"的样子。
  const statuses = events
    .filter((event) => event.type === "run.status_changed")
    .map((event) => (event.payload as { status: string }).status);
  assert.ok(statuses.includes("failed"), `run should be closed, saw ${statuses.join(", ")}`);
});

test("a planner failure closes its run instead of leaving it planning", async (t) => {
  const dataDirectory = await home(t);
  const planner = {
    async plan(): Promise<never> {
      throw new Error("planner exploded");
    },
  };

  await assert.rejects(
    runQuery(dataDirectory, "帮我写一份报告到 out/report.md", {}, undefined, {
      planner,
      agents: createScriptedAgentRegistry(),
      workspacePath: dataDirectory,
    }),
    /planner exploded/,
  );

  const events = await journalEvents(dataDirectory);
  const statuses = events
    .filter((event) => event.type === "run.status_changed")
    .map((event) => event.payload as { status?: string; reason?: string });
  assert.equal(statuses.at(-1)?.status, "failed");
  assert.match(statuses.at(-1)?.reason ?? "", /planning failed: planner exploded/);
});

test("a declared local responsibility is not rerouted by an operations word in the content", async (t) => {
  const dataDirectory = await home(t);
  const result = await runQuery(dataDirectory, "Record that the deploy target is production.", {
    kind: "query",
    payload: {
      source: "main-agent",
      responsibility: "write",
      acceptanceCriteria: ["MEMORY.md records production."],
    },
  }, undefined, { agents: createScriptedAgentRegistry(), workspacePath: dataDirectory });

  assert.equal(result.status, "completed");
  assert.equal(result.routing?.selectedAgentId, "worker");
});

test("the dispatch decision is journaled before the worker runs", async (t) => {
  const dataDirectory = await home(t);

  await runQuery(dataDirectory, "请让 worker 起草说明", {}, undefined, {
    agents: createScriptedAgentRegistry(),
    workspacePath: dataDirectory,
  });

  const events = await journalEvents(dataDirectory);
  const decisionIndex = events.findIndex((event) => event.type === "dispatch.decided");
  const firstExecution = events.findIndex((event) => (
    event.type === "execution.started" || event.type === "subagent.dispatched"
  ));

  assert.ok(decisionIndex >= 0, "the routing decision must be recorded");
  // Recording after the fact would be useless for a supervisor that dies mid-dispatch.
  // 事后补记对派发中途死掉的 Supervisor 毫无价值。
  assert.ok(firstExecution < 0 || decisionIndex < firstExecution, "the decision must precede execution");
});

test("routing without an explicit request still records why a worker was chosen", async (t) => {
  const dataDirectory = await home(t);

  const result = await runQuery(dataDirectory, "调研一下这个库的现状", {}, undefined, {
    agents: createScriptedAgentRegistry(),
    workspacePath: dataDirectory,
  });

  assert.equal(result.status, "completed");
  assert.equal(result.routing?.selectedAgentId, "worker");
  assert.equal(result.routing?.source, "rule");
});

test("a disabled worker cannot be selected even when it is the best match", async (t) => {
  const dataDirectory = await home(t);
  const profiles = defaultWorkerProfiles().map((profile) => (
    profile.id === "worker" ? { ...profile, enabled: false } : profile
  ));

  const result = await runQuery(
    dataDirectory,
    "请使用 worker 调研这个库",
    {},
    { agents: profiles },
    { agents: createScriptedAgentRegistry(), workspacePath: dataDirectory },
  );

  assert.equal(result.status, "blocked");
  assert.equal(result.blocked?.code, "REQUESTED_AGENT_DISABLED");
});

test("a single-agent step records its final answer, not only its evidence", async (t) => {
  const dataDirectory = await home(t);
  const result = await runQuery(dataDirectory, "请让 worker 复核这份材料", {}, undefined, {
    agents: createScriptedAgentRegistry(),
    workspacePath: dataDirectory,
  });
  const events = await journalEvents(dataDirectory);
  const completed = events.find((event) => event.type === "execution.completed" && event.runId === result.runId);
  assert.ok(completed, "the step's answer must be journaled");
  const payload = completed.payload as { stepId?: string; summary?: string };
  assert.equal(typeof payload.stepId, "string");
  assert.match(payload.summary ?? "", /worker completed step/);
  // The answer is a separate record from the evidence; without it the review
  // card could only list what the worker touched.
  // 回答是与证据分开的一条记录；没有它，复核卡只能列出 Worker 碰过什么。
  assert.ok(events.some((event) => event.type === "evidence.recorded" && event.runId === result.runId));
});

test("a caller that stops waiting aborts the run it started", async (t) => {
  // runQuery accepted no signal, so a stopped desktop turn or a cancelled
  // dispatch_task left the run executing.
  // runQuery 以前不接受 signal，因此停止的桌面回合或取消的 dispatch_task 会让 Run 继续执行。
  const dataDirectory = await home(t);
  const controller = new AbortController();
  controller.abort(new Error("the owner stopped the turn"));
  // An aborted caller ends the attempt, and the Kernel refuses to finish a run
  // whose execution claim is gone; either way no completion is recorded.
  // 中止的调用方结束该次尝试，Kernel 拒绝完成已失去执行领取的 Run；两种情况下都不会记录完成。
  await assert.rejects(
    () => runQuery(
      dataDirectory,
      "请只回复：收到。",
      {},
      undefined,
      { agents: createScriptedAgentRegistry(), workspacePath: dataDirectory, signal: controller.signal },
    ),
    /lost its execution claim|cancelled|aborted/i,
  );
  const events = await journalEvents(dataDirectory);
  assert.equal(
    events.some((event) => event.type === "run.status_changed" && (event.payload as { status?: string }).status === "completed"),
    false,
    "an aborted run must not report completion",
  );
});

test("a shutdown signal ends the post-run extraction wait instead of blocking behind the lock", async (t) => {
  // The daemon passes its shutdown signal as memorySignal. Without it the
  // extraction step queued behind another holder of the extraction lock would
  // wait with no deadline, and close() would stay blocked until SIGKILL.
  // Daemon 把关停信号作为 memorySignal 传入。没有它，排在提炼锁持有者后面的提炼步骤会无限期
  // 等待，close() 会被阻塞到 SIGKILL。
  const dataDirectory = await home(t);
  let release!: () => void;
  const held = workspaceExecutionLock.run(join(dataDirectory, "memory-extraction-lock"), () => new Promise<void>((resolve) => { release = resolve; }));
  t.after(async () => {
    release();
    await held;
  });
  const shutdown = new AbortController();
  shutdown.abort(new Error("The daemon is shutting down."));
  let timer: NodeJS.Timeout | undefined;
  const outcome = await Promise.race([
    runQuery(
      dataDirectory,
      "请让 worker 复核这份材料",
      {},
      undefined,
      { agents: createScriptedAgentRegistry(), workspacePath: dataDirectory, memorySignal: shutdown.signal },
    ).then((result) => ({ status: result.status, proposed: result.memoryCandidatesProposed })),
    new Promise<"blocked">((resolve) => { timer = setTimeout(() => resolve("blocked"), 4_000); }),
  ]);
  clearTimeout(timer);
  assert.notEqual(outcome, "blocked", "an aborted memorySignal must end the extraction wait");
  assert.ok(typeof outcome === "object", "the run must settle once the wait ends");
  assert.equal(outcome.status, "completed");
  assert.equal(outcome.proposed, 0);
});

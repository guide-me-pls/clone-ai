/**
 * Orchestrator dispatch contract: one Main Agent spawning bounded child
 * tasks through tools, with real Kernel execution and no peer message bus.
 *
 * 编排者派发契约：一个主 Agent 通过工具派生有界子任务，走真实 Kernel 执行，没有对等消息总线。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { runAgentLoop, type AgentModelResponse } from "../src/agent/loop.ts";
import { executeQueryRunInline, runQuery } from "../src/application/run-query.ts";
import type { CloneSettings } from "../src/config/worker-settings.ts";
import { defaultWorkerProfiles } from "../src/config/worker-settings.ts";
import { createJournalStore } from "../src/core/sqlite-journal.ts";
import { isDispatchParallelSafe, dispatchTaskTool, validateDispatchTask } from "../src/main-agent/tools/dispatch-task.ts";
import { createRunResultTool } from "../src/main-agent/tools/run-result-tool.ts";
import { kernelToolDefinitions } from "../src/main-agent/tools/kernel-tools.ts";
import type { ExecutionAssignment, ExecutionEvent, RuntimeAdapter, RuntimeCapabilities } from "../src/core/contracts.ts";
import { StaticAgentRegistry } from "../src/workers/static-worker-registry.ts";

async function tempDir(t: TestContext, prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function setupHome(t: TestContext): Promise<{ dataDirectory: string; workspacePath: string }> {
  const dataDirectory = await tempDir(t, "orch-home-");
  const workspacePath = await tempDir(t, "orch-ws-");
  await writeFile(join(workspacePath, "notes-a.txt"), "alpha notes\n", "utf8");
  await writeFile(join(workspacePath, "notes-b.txt"), "beta notes\n", "utf8");
  await writeFile(join(dataDirectory, "config.json"), JSON.stringify({ version: 1, maxConcurrentWorkers: 4 }), "utf8");
  return { dataDirectory, workspacePath };
}

/**
 * A scripted worker that tracks concurrent executions and waits on a shared
 * latch so overlap is measured deterministically, without fixed sleeps.
 * 记录并发执行并在共享门闩上等待的脚本化 Worker：不用固定 sleep 就能确定性地测出重叠。
 */
class OverlapWorker implements RuntimeAdapter {
  readonly id = "worker";
  readonly providerId = "scripted";
  active = 0;
  maxActive = 0;
  activeWritePaths: string[] = [];
  overlaps = 0;
  private arrivals = 0;
  private readonly expected: number;

  constructor(expected = 2) {
    this.expected = expected;
  }

  async capabilities(): Promise<RuntimeCapabilities> {
    return {
      resume: false,
      cancellation: false,
      approvalCallback: false,
      parallelAssignments: true,
      work: ["research", "filesystem_read", "filesystem_write", "drafting"],
      evidenceKinds: ["artifact", "observation"],
    };
  }

  async *execute(input: ExecutionAssignment): AsyncIterable<ExecutionEvent> {
    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
    const writeScope = (input.step.scopes ?? []).some((scope) => scope.domain === "files" && scope.access !== "read");
    const currentWrites = writeScope
      ? (input.step.scopes ?? []).filter((scope) => scope.domain === "files" && scope.access !== "read").map((scope) => scope.resource)
      : [];
    for (const other of this.activeWritePaths) {
      if (currentWrites.some((path) => path === other || path.startsWith(`${other}/`) || other.startsWith(`${path}/`))) {
        this.overlaps += 1;
      }
    }
    this.activeWritePaths.push(...currentWrites);

    this.arrivals += 1;
    const releaseAt = Date.now() + 400;
    while (this.arrivals < this.expected && Date.now() < releaseAt) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 5));
    }

    if (writeScope && currentWrites.length > 0) {
      await writeFile(currentWrites[0]!, `written by ${input.run.id}\n`, "utf8");
    }
    const evidencePath = currentWrites[0] ?? join(input.workspacePath ?? "", "notes-a.txt");
    yield {
      type: "evidence",
      evidence: {
        kind: writeScope ? "artifact" : "observation",
        summary: `Read ${evidencePath}`,
        locator: evidencePath,
      },
    };
    yield { type: "completed", summary: `finished ${input.step.id}` };
    for (const path of currentWrites) {
      this.activeWritePaths = this.activeWritePaths.filter((entry) => entry !== path);
    }
    this.active -= 1;
  }
}

function scriptedRegistry(adapter: RuntimeAdapter): StaticAgentRegistry {
  return new StaticAgentRegistry([adapter]);
}

function defaultSettings(): CloneSettings {
  return { agents: defaultWorkerProfiles() };
}

test("dispatch_task parallel-safety policy separates read, scoped write and unscoped write", () => {
  assert.equal(isDispatchParallelSafe({ responsibility: "read" }), true);
  assert.equal(isDispatchParallelSafe({ responsibility: "write" }), false);
  assert.equal(isDispatchParallelSafe({ responsibility: "write", writePaths: [] }), false);
  assert.equal(isDispatchParallelSafe({ responsibility: "write", writePaths: ["/tmp/a.md"] }), false);

  const badPath = validateDispatchTask({
    objective: "edit",
    acceptanceCriteria: ["done"],
    responsibility: "write",
    writePaths: ["relative/path.md"],
  });
  assert.equal(badPath.ok, false);
  const badOutside = validateDispatchTask({
    objective: "edit",
    acceptanceCriteria: ["done"],
    responsibility: "write",
    workspacePath: "/tmp/workspace",
    writePaths: ["/etc/outside"],
  });
  assert.equal(badOutside.ok, false);
});

test("two read-only dispatch_task calls issued in one model response execute concurrently", async (t) => {
  const { dataDirectory, workspacePath } = await setupHome(t);
  const worker = new OverlapWorker(2);
  const registry = scriptedRegistry(worker);
  const tool = dispatchTaskTool({ dataDirectory, workspacePath });

  let round = 0;
  await runAgentLoop({
    model: {
      async complete(): Promise<AgentModelResponse> {
        round += 1;
        if (round === 1) {
          return {
            content: null,
            toolCalls: [
              { id: "c1", name: "dispatch_task", arguments: JSON.stringify({ objective: "read notes-a", acceptanceCriteria: ["read notes-a"], responsibility: "read" }) },
              { id: "c2", name: "dispatch_task", arguments: JSON.stringify({ objective: "read notes-b", acceptanceCriteria: ["read notes-b"], responsibility: "read" }) },
            ],
          };
        }
        return { content: "finished both", toolCalls: [] };
      },
    },
    tools: [{
      name: "dispatch_task",
      description: tool.description,
      isParallelSafe: isDispatchParallelSafe,
      run: async (args) => {
        const result = await runQuery(dataDirectory, String(args.objective), {
          payload: { responsibility: "read", acceptanceCriteria: args.acceptanceCriteria as string[] },
        }, defaultSettings(), {
          agents: registry,
          workspacePath,
        });
        return { content: JSON.stringify({ status: result.status }) };
      },
    }],
    messages: [{ role: "user", content: "run two reads" }],
    maxRounds: 2,
  });
  assert.equal(worker.maxActive, 2, `expected 2 concurrent read workers, got maxActive=${worker.maxActive}`);
});

test("Kernel write-scope leases serialize overlapping writes and run disjoint writes concurrently", async (t) => {
  const { dataDirectory, workspacePath } = await setupHome(t);
  const fileA = join(workspacePath, "a.md");
  const fileB = join(workspacePath, "b.md");
  await writeFile(fileA, "start\n", "utf8");
  await writeFile(fileB, "start\n", "utf8");

  const disjoint = new OverlapWorker(2);
  const disjointResults = await Promise.all([
    runQuery(dataDirectory, "write a.md", { payload: { responsibility: "write", acceptanceCriteria: ["a.md exists"], writePaths: [fileA], workerBrief: `Write ${fileA}` } }, defaultSettings(), { agents: scriptedRegistry(disjoint), workspacePath }),
    runQuery(dataDirectory, "write b.md", { payload: { responsibility: "write", acceptanceCriteria: ["b.md exists"], writePaths: [fileB], workerBrief: `Write ${fileB}` } }, defaultSettings(), { agents: scriptedRegistry(disjoint), workspacePath }),
  ]);
  assert.deepEqual(disjointResults.map((item) => item.status), ["completed", "completed"]);
  assert.equal(disjoint.maxActive, 2, `disjoint writePaths must overlap, maxActive=${disjoint.maxActive}`);
  assert.equal(disjoint.overlaps, 0, "disjoint write scopes must never overlap inside the Kernel lease");

  const overlapping = new OverlapWorker(2);
  const overlappingResults = await Promise.all([
    runQuery(dataDirectory, "write a.md first", { payload: { responsibility: "write", acceptanceCriteria: ["a.md written"], writePaths: [fileA], workerBrief: `Write ${fileA}` } }, defaultSettings(), { agents: scriptedRegistry(overlapping), workspacePath }),
    runQuery(dataDirectory, "write a.md second", { payload: { responsibility: "write", acceptanceCriteria: ["a.md written"], writePaths: [fileA], workerBrief: `Write ${fileA}` } }, defaultSettings(), { agents: scriptedRegistry(overlapping), workspacePath }),
  ]);
  assert.deepEqual(overlappingResults.map((item) => item.status), ["completed", "completed"]);
  assert.equal(overlapping.overlaps, 0, `overlapping writes must never overlap, got ${overlapping.overlaps} overlaps`);
  assert.equal(overlapping.maxActive, 1, `overlapping writePaths must serialize, maxActive=${overlapping.maxActive}`);
});

test("queued plan can execute inline and get_run_result reads background results", async (t) => {
  const { dataDirectory, workspacePath } = await setupHome(t);

  const toolMap = new Map(kernelToolDefinitions({
    dataDirectory,
    workspacePath,
    conversationId: "conv-orchestrator",
  }).map((tool) => [tool.name, tool]));

  const queued = toolMap.get("propose_work_plan")!;
  const proposed = await queued.execute("call-1", {
    summary: "Read and report on notes",
    informationOnly: true,
    steps: [{
      id: "read-notes",
      title: "Read notes",
      instructions: `Read ${join(workspacePath, "notes-a.txt")}`,
      risk: "read_only",
      acceptanceCriteria: ["Read the note"],
      requiredCapabilities: ["research", "filesystem_read"],
      agentId: "worker",
    }],
  });
  const proposedPayload = JSON.parse(String(proposed.content[0]?.text ?? "{}")) as { accepted: boolean; runId?: string };
  assert.equal(proposedPayload.accepted, true, JSON.stringify(proposedPayload));
  assert.ok(proposedPayload.runId);

  const getResultTool = createRunResultTool({ dataDirectory, conversationId: "conv-orchestrator" });
  const pending = await getResultTool.execute("call-2", { runId: proposedPayload.runId });
  const pendingPayload = JSON.parse(String(pending.content[0]?.text ?? "{}")) as { settled?: boolean };
  assert.equal(pendingPayload.settled, false);

  const inline = await executeQueryRunInline(dataDirectory, proposedPayload.runId!, defaultSettings(), {
    agents: scriptedRegistry(new OverlapWorker(1)),
    workspacePath,
  });
  assert.equal(inline.status, "completed", JSON.stringify(inline));
  assert.ok(inline.result?.summary.includes("finished"));

  const after = await getResultTool.execute("call-3", { runId: proposedPayload.runId });
  const afterPayload = JSON.parse(String(after.content[0]?.text ?? "{}")) as { settled?: boolean; status?: string };
  assert.equal(afterPayload.settled, true, JSON.stringify(afterPayload));
  assert.equal(afterPayload.status, "completed");
  assert.match(JSON.stringify(afterPayload), /finished/);

  const journal = createJournalStore(dataDirectory);
  try {
    const events = await journal.list();
    assert.ok(events.some((event) => event.type === "plan.created"), "Kernel journaled the accepted plan");
  } finally {
    (journal as { close?: () => void }).close?.();
  }
});


test("loadPersistedWorkerSettings reads persisted WorkerSettings and returns undefined on corrupt settings", async (t) => {
  // Verifies inline propose_work_plan's default settings source: without it nativeTools fell back to defaultWorkerProfiles().
  // 验证内联 propose_work_plan 的默认配置来源：缺了它，nativeTools 会退回 defaultWorkerProfiles() 而忽略所有者配置。
  const { loadPersistedWorkerSettings } = await import("../src/main-agent/tools/kernel-tools.ts");
  const { WorkerSettingsStore, defaultWorkerProfiles } = await import("../src/config/worker-settings.ts");
  const { resolveClonePaths } = await import("../src/config/clone-home.ts");
  const { writeFile } = await import("node:fs/promises");
  const dataDirectory = await mkdtemp(join(tmpdir(), "inline-settings-"));
  t.after(async () => { await rm(dataDirectory, { recursive: true, force: true }); });

  const defaults = await loadPersistedWorkerSettings(dataDirectory);
  assert.equal(defaults?.agents.length, defaultWorkerProfiles().length, "fresh clone home resolves default agents cleanly");

  const target = defaultWorkerProfiles()[0]!;
  const store = new WorkerSettingsStore(resolveClonePaths({ dataDirectory }).legacyAgentsFile);
  await store.updateAgent(target.id, { modelProfileId: "owner-picked-model" });
  const persisted = await loadPersistedWorkerSettings(dataDirectory);
  assert.equal(persisted?.agents.find((agent) => agent.id === target.id)?.modelProfileId, "owner-picked-model");

  await writeFile(resolveClonePaths({ dataDirectory }).legacyAgentsFile, "{ broken", "utf8");
  assert.equal(await loadPersistedWorkerSettings(dataDirectory), undefined, "corrupt settings never crash inline plan tool");
});

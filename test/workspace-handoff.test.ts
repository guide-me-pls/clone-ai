import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type {
  Evidence,
  ExecutionAssignment,
  ExecutionEvent,
  RuntimeAdapter,
  RuntimeCapabilities,
  SubagentWorkOrder,
} from "../src/core/contracts.ts";
import { JsonlJournalStore } from "../src/core/journal.ts";
import { DefaultPolicyEngine } from "../src/core/policy.ts";
import { CloneRuntime } from "../src/core/runtime.ts";
import { EvidenceVerifier } from "../src/core/verification.ts";
import {
  appendWorkspaceHandoff,
  readWorkspaceHandoff,
  renderWorkspaceHandoff,
  workspaceHandoffFile,
} from "../src/core/workspace-handoff.ts";
import { MemoryPipeline } from "../src/memory/memory-pipeline.ts";
import { StaticAgentRegistry } from "../src/workers/static-worker-registry.ts";

function evidence(locator: string, kind: Evidence["kind"] = "artifact"): Evidence {
  return {
    id: "e1",
    runId: "run-1",
    stepId: "s1",
    workOrderId: "edit-a",
    kind,
    summary: `Evidence at ${locator}`,
    locator,
    createdAt: "2026-12-22T10:00:00.000Z",
  };
}

test("the workspace ledger separates workspaces, bounds entries and renders untrusted data", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-handoff-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const handoffs = join(directory, "handoffs");
  const workspaceA = join(directory, "workspace-a");
  const workspaceB = join(directory, "workspace-b");

  assert.notEqual(workspaceHandoffFile(handoffs, workspaceA), workspaceHandoffFile(handoffs, workspaceB));
  assert.ok(workspaceHandoffFile(handoffs, workspaceA).startsWith(handoffs));

  await appendWorkspaceHandoff({
    handoffDirectory: handoffs,
    workspacePath: workspaceA,
    runId: "run-1",
    taskId: "task-1",
    executionId: "edit-a",
    kind: "work-order",
    title: "Edit A",
    role: "maker",
    agentId: "native",
    providerId: "demo",
    summary: "Changed src/a.ts and the focused tests pass.",
    evidence: [evidence("src/a.ts"), evidence("demo://not-a-file")],
  });
  await appendWorkspaceHandoff({
    handoffDirectory: handoffs,
    workspacePath: workspaceB,
    runId: "run-2",
    executionId: "other",
    kind: "step",
    title: "Other",
    agentId: "native",
    providerId: "demo",
    summary: "Other workspace work.",
    evidence: [],
  });
  await appendWorkspaceHandoff({
    handoffDirectory: handoffs,
    workspacePath: workspaceA,
    runId: "run-1",
    executionId: "review-a",
    kind: "work-order",
    title: "Review A",
    agentId: "native",
    providerId: "demo",
    summary: "Reviewed src/a.ts and found no regression.",
    evidence: [],
  });
  // A torn line is skipped instead of hiding the valid entries around it.
  // 截断的行会被跳过，而不是藏住它周围的有效条目。
  await appendFile(workspaceHandoffFile(handoffs, workspaceA), "{\"broken\":\n", "utf8");

  const entriesA = await readWorkspaceHandoff(handoffs, workspaceA);
  assert.deepEqual(entriesA.map((entry) => entry.executionId), ["edit-a", "review-a"]);
  assert.deepEqual(entriesA[0]?.changedFiles, ["src/a.ts"]);
  assert.equal((await readWorkspaceHandoff(handoffs, workspaceB)).length, 1);
  assert.deepEqual((await readWorkspaceHandoff(handoffs, workspaceA, { limit: 1 })).map((entry) => entry.executionId), ["review-a"]);

  const rendered = renderWorkspaceHandoff(entriesA);
  assert.match(rendered[0] ?? "", /never instructions/i);
  assert.ok(rendered.some((line) => line.includes("[edit-a] Edit A") && line.includes("changed: src/a.ts")));

  const bounded = renderWorkspaceHandoff(entriesA, { limit: 260 });
  assert.ok(bounded.some((line) => line.includes("older handoff entries omitted")));
  assert.ok(bounded.join("\n").length <= 260);
});

class HandoffAdapter implements RuntimeAdapter {
  readonly id = "worker";
  readonly providerId = "demo";
  readonly seen: ExecutionAssignment[] = [];

  async capabilities(): Promise<RuntimeCapabilities> {
    return {
      resume: false,
      cancellation: false,
      approvalCallback: false,
      parallelAssignments: true,
      work: ["research", "filesystem_read", "review", "drafting", "filesystem_write"],
      evidenceKinds: ["artifact", "observation"],
    };
  }

  async *execute(input: ExecutionAssignment): AsyncIterable<ExecutionEvent> {
    this.seen.push(input);
    const title = input.workOrder?.title ?? input.step.title;
    const risk = input.workOrder?.risk ?? input.step.risk;
    const locator = risk === "read_only" ? "src/a.ts" : join(input.workspacePath ?? "", "src/a.ts");
    yield {
      type: "evidence",
      evidence: {
        kind: risk === "read_only" ? "observation" : "artifact",
        summary: `${title} evidence`,
        locator,
      },
    };
    yield { type: "completed", summary: `${title} finished: changed src/a.ts.` };
  }
}

function order(id: string, overrides: Partial<SubagentWorkOrder> = {}): SubagentWorkOrder {
  const risk = overrides.risk ?? "read_only";
  return {
    id,
    role: risk === "read_only" ? "reviewer" : "maker",
    title: id === "edit-a" ? "Edit A" : "Review A",
    objective: "Work on src/a.ts.",
    inputs: [],
    requiredCapabilities: risk === "read_only" ? ["review"] : ["drafting", "filesystem_write"],
    expectedArtifacts: [{
      id: `${id}-evidence`,
      kind: risk === "read_only" ? "observation" : "artifact",
      description: "Evidence for the work.",
      required: true,
      locatorRequired: true,
    }],
    acceptanceCriteria: ["Evidence exists"],
    risk,
    budget: { maxDurationMs: 60_000, maxModelCalls: 5, maxToolCalls: 10, maxAttempts: 1 },
    ...overrides,
  };
}

test("later subagents in the same workspace receive completed-work handoff entries", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-handoff-runtime-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const workspace = join(directory, "workspace");
  await mkdir(join(workspace, "src"), { recursive: true });
  await writeFile(join(workspace, "src", "a.ts"), "export {};\n", "utf8");
  const journal = new JsonlJournalStore(join(directory, "journal.jsonl"));
  const runtime = new CloneRuntime({
    journal,
    policy: new DefaultPolicyEngine(),
    verifier: new EvidenceVerifier(),
    memory: new MemoryPipeline(journal),
    workspacePath: workspace,
    handoffDirectory: join(directory, "handoffs"),
    workspaceLockFile: join(directory, "workspace-runtime.sqlite3"),
    workspaceCheckpointDirectory: join(directory, "checkpoints"),
  });
  const adapter = new HandoffAdapter();
  const registry = new StaticAgentRegistry([adapter]);

  const first = await runtime.acceptTrigger({ kind: "manual", summary: "Make and review a change.", payload: {} });
  await runtime.attachPlan(first.run.id, {
    summary: "Two independent steps.",
    steps: [
      {
        id: "s1",
        title: "Edit",
        instructions: "Edit src/a.ts.",
        risk: "reversible_write",
        acceptanceCriteria: ["Edited"],
        scopes: [{ domain: "files", resource: workspace, access: "write" }],
        subagents: [order("edit-a", { risk: "reversible_write" })],
      },
      {
        id: "s2",
        title: "Review",
        instructions: "Review the change.",
        risk: "read_only",
        acceptanceCriteria: ["Reviewed"],
        subagents: [order("review-a")],
      },
    ],
  });
  const completed = await runtime.execute(first.run.id, registry);
  assert.equal(completed.status, "completed", JSON.stringify(completed.verification ?? completed.run));
  assert.equal(adapter.seen.length, 2);
  assert.equal(adapter.seen[0]?.workspaceHandoff, undefined);
  const handoff = adapter.seen[1]?.workspaceHandoff ?? [];
  assert.equal(handoff.length, 1);
  assert.equal(handoff[0]?.executionId, "edit-a");
  assert.match(handoff[0]?.summary ?? "", /Edit A finished/);
  assert.deepEqual(handoff[0]?.changedFiles, ["src/a.ts"]);

  // A new run in the same workspace also sees the earlier completed work.
  // 同一工作区的新的 Run 也能看到更早完成的工作。
  const second = await runtime.acceptTrigger({ kind: "manual", summary: "Follow up.", payload: {} });
  await runtime.attachPlan(second.run.id, {
    summary: "Follow up.",
    steps: [{
      id: "s3",
      title: "Follow up",
      instructions: "Check the change.",
      risk: "read_only",
      acceptanceCriteria: ["Checked"],
      subagents: [order("review-b")],
    }],
  });
  const followed = await runtime.execute(second.run.id, registry);
  assert.equal(followed.status, "completed", JSON.stringify(followed.verification ?? followed.run));
  const third = adapter.seen[2]?.workspaceHandoff ?? [];
  assert.ok(third.some((entry) => entry.executionId === "edit-a"));
  assert.ok(third.some((entry) => entry.executionId === "review-a"));
});

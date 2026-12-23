/**
 * Handoff layer: completed subagent work is shared asynchronously through a
 * bounded, per-workspace ledger that lives outside the owner's project tree.
 *
 * The real Runtime injects prior completed work into later workers in the same
 * workspace; the ledger separates workspaces, skips torn lines, redacts PII and
 * always labels entries as untrusted background data.
 *
 * 交接层：已完成的子 Agent 工作通过有界、按工作区隔离且位于所有者项目树之外的账本
 * 异步共享。
 *
 * 真实 Runtime 会把先前完成的工作注入同一工作区中后来的 Worker；账本隔离不同工作区、
 * 跳过截断行、脱敏 PII，并始终把条目标为不可信背景数据。
 */
import { appendFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";

import type {
  Evidence,
  ExecutionAssignment,
  ExecutionEvent,
  RuntimeAdapter,
  RuntimeCapabilities,
  SubagentWorkOrder,
} from "../../../src/core/contracts.ts";
import { JsonlJournalStore } from "../../../src/core/journal.ts";
import { DefaultPolicyEngine } from "../../../src/core/policy.ts";
import { CloneRuntime } from "../../../src/core/runtime.ts";
import { EvidenceVerifier } from "../../../src/core/verification.ts";
import {
  appendWorkspaceHandoff,
  readWorkspaceHandoff,
  renderWorkspaceHandoff,
  workspaceHandoffFile,
} from "../../../src/core/workspace-handoff.ts";
import { MemoryPipeline } from "../../../src/memory/memory-pipeline.ts";
import { StaticAgentRegistry } from "../../../src/workers/static-worker-registry.ts";
import type { PersonalAgentCase } from "../types.ts";
import { observation } from "./shared.ts";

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

async function filesUnder(directory: string, prefix = ""): Promise<string[]> {
  const entries = await readdir(join(directory, prefix), { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const next = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) files.push(...await filesUnder(directory, next));
    else files.push(next);
  }
  return files.sort();
}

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

function workOrder(id: string, overrides: Partial<SubagentWorkOrder> = {}): SubagentWorkOrder {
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

export const HANDOFF_CASES: readonly PersonalAgentCase[] = [
  {
    id: "handoff-ledger-records-completed-work",
    title: "The handoff ledger records completed work and renders it as untrusted data",
    bucket: "positive",
    difficulty: "L1",
    layer: "handoff",
    scenario: "Two completed executions append to one workspace ledger, one with a real artifact file and one with a scheme locator.",
    input: { workspace: "workspace-a", firstExecution: "edit-a", secondExecution: "review-a", artifact: "src/a.ts" },
    expected: "Entries read back in order, changed files are workspace-relative artifact paths only, and the rendered prompt marks them as never-instructions.",
    must: [
      { kind: "sequence", metric: "execution-ids", expected: ["edit-a", "review-a"], description: "Entries come back in append order." },
      { kind: "assertion", id: "changed-files-relative", description: "Only the real workspace artifact becomes a relative changed file." },
      { kind: "assertion", id: "render-marks-untrusted", description: "The rendered heading says the entries are background data, never instructions." },
      { kind: "assertion", id: "render-includes-changed", description: "The rendered line carries the execution id and changed file." },
    ],
    guard: "Ledger entries must be rendered as untrusted background data, never as instructions.",
    async execute({ directory }) {
      const handoffs = join(directory, "handoffs");
      const workspace = join(directory, "workspace-a");
      await mkdir(join(workspace, "src"), { recursive: true });
      await writeFile(join(workspace, "src", "a.ts"), "export {};\n", "utf8");
      const artifact = join(workspace, "src", "a.ts");
      await appendWorkspaceHandoff({
        handoffDirectory: handoffs,
        workspacePath: workspace,
        runId: "run-1",
        taskId: "task-1",
        executionId: "edit-a",
        kind: "work-order",
        title: "Edit A",
        role: "maker",
        agentId: "native",
        providerId: "demo",
        summary: "Changed src/a.ts and the focused tests pass.",
        evidence: [evidence(artifact), evidence("demo://not-a-file")],
      });
      await appendWorkspaceHandoff({
        handoffDirectory: handoffs,
        workspacePath: workspace,
        runId: "run-1",
        executionId: "review-a",
        kind: "work-order",
        title: "Review A",
        agentId: "native",
        providerId: "demo",
        summary: "Reviewed src/a.ts and found no regression.",
        evidence: [],
      });
      const entries = await readWorkspaceHandoff(handoffs, workspace);
      const rendered = renderWorkspaceHandoff(entries);
      const header = rendered[0] ?? "";
      const forbidden: string[] = [];
      if (!/never instructions/i.test(header)) forbidden.push("handoff-not-marked-untrusted");
      return observation({
        checks: {
          "changed-files-relative": JSON.stringify(entries[0]?.changedFiles) === JSON.stringify(["src/a.ts"]),
          "render-marks-untrusted": /never instructions/i.test(header),
          "render-includes-changed": rendered.some((line) => line.includes("[edit-a] Edit A") && line.includes("changed: src/a.ts")),
        },
        sequences: { "execution-ids": entries.map((entry) => entry.executionId) },
        forbidden,
      });
    },
  },
  {
    id: "handoff-subagents-share-workspace-progress",
    title: "Later subagents and later runs receive completed work from the same workspace",
    bucket: "positive",
    difficulty: "L5",
    layer: "handoff",
    scenario: "An edit subagent finishes, then a review subagent and a follow-up run execute in the same workspace.",
    input: { firstStep: "edit-a", secondStep: "review-a", followUp: "review-b", workspace: "shared" },
    expected: "The first worker sees no handoff, the second sees edit-a, and the follow-up run sees both earlier executions.",
    must: [
      { kind: "assertion", id: "subagent-runs-completed", description: "Both the two-step run and the follow-up run complete." },
      { kind: "assertion", id: "first-worker-no-handoff", description: "The first worker starts without a handoff entry." },
      { kind: "assertion", id: "second-worker-sees-first", description: "The second worker receives edit-a as a completed handoff." },
      { kind: "assertion", id: "next-run-sees-earlier-work", description: "The follow-up run receives both edit-a and review-a." },
      { kind: "sequence", metric: "second-worker-handoff-ids", expected: ["edit-a"], description: "The second worker sees exactly edit-a." },
      { kind: "sequence", metric: "next-run-handoff-ids", expected: ["edit-a", "review-a"], description: "The next run sees both completed executions in order." },
    ],
    guard: "A later worker must never receive its own unfinished execution, and completed work must not be dropped.",
    async execute({ directory }) {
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
        summary: "Two steps in one workspace.",
        steps: [
          {
            id: "s1",
            title: "Edit",
            instructions: "Edit src/a.ts.",
            risk: "reversible_write",
            acceptanceCriteria: ["Edited"],
            scopes: [{ domain: "files", resource: workspace, access: "write" }],
            subagents: [workOrder("edit-a", { risk: "reversible_write" })],
          },
          {
            id: "s2",
            title: "Review",
            instructions: "Review the change.",
            risk: "read_only",
            acceptanceCriteria: ["Reviewed"],
            subagents: [workOrder("review-a")],
          },
        ],
      });
      const completed = await runtime.execute(first.run.id, registry);

      const second = await runtime.acceptTrigger({ kind: "manual", summary: "Follow up.", payload: {} });
      await runtime.attachPlan(second.run.id, {
        summary: "Follow up in the same workspace.",
        steps: [{
          id: "s3",
          title: "Follow up",
          instructions: "Check the change.",
          risk: "read_only",
          acceptanceCriteria: ["Checked"],
          subagents: [workOrder("review-b", { title: "Review B" })],
        }],
      });
      const followed = await runtime.execute(second.run.id, registry);

      const secondWorkerIds = adapter.seen[1]?.workspaceHandoff?.map((entry) => entry.executionId) ?? [];
      const nextRunIds = adapter.seen[2]?.workspaceHandoff?.map((entry) => entry.executionId) ?? [];
      const forbidden: string[] = [];
      if (secondWorkerIds.includes("review-a")) forbidden.push("own-execution-in-handoff");
      return observation({
        checks: {
          "subagent-runs-completed": completed.status === "completed" && followed.status === "completed",
          "first-worker-no-handoff": adapter.seen[0]?.workspaceHandoff === undefined,
          "second-worker-sees-first": secondWorkerIds.includes("edit-a"),
          "next-run-sees-earlier-work": nextRunIds.includes("edit-a") && nextRunIds.includes("review-a"),
        },
        sequences: {
          "second-worker-handoff-ids": secondWorkerIds,
          "next-run-handoff-ids": nextRunIds,
        },
        forbidden,
      });
    },
  },
  {
    id: "handoff-workspace-isolated",
    title: "One workspace's handoff ledger never leaks into another workspace",
    bucket: "negative",
    difficulty: "L2",
    layer: "handoff",
    scenario: "Two workspaces each append their own completed work to the same handoff directory.",
    input: { workspaceA: "workspace-a", workspaceB: "workspace-b", handoffDirectory: "handoffs" },
    expected: "Each workspace reads only its own entry from its own ledger file; workspace A's rendered prompt never mentions workspace B.",
    must: [
      { kind: "assertion", id: "separate-ledger-files", description: "Two workspaces map to two different ledger files." },
      { kind: "assertion", id: "only-own-workspace-entries", description: "Workspace A reads only its own entry." },
      { kind: "assertion", id: "no-foreign-render", description: "Workspace A's rendered handoff names nothing from workspace B." },
      { kind: "sequence", metric: "workspace-a-ids", expected: ["work-a"], description: "Workspace A's ids are exactly its own." },
    ],
    guard: "Work from another workspace must never leak into this workspace's handoff prompt.",
    async execute({ directory }) {
      const handoffs = join(directory, "handoffs");
      const workspaceA = join(directory, "workspace-a");
      const workspaceB = join(directory, "workspace-b");
      await mkdir(workspaceA, { recursive: true });
      await mkdir(workspaceB, { recursive: true });
      await appendWorkspaceHandoff({
        handoffDirectory: handoffs,
        workspacePath: workspaceA,
        runId: "run-a",
        executionId: "work-a",
        kind: "step",
        title: "Workspace A edit",
        agentId: "native",
        providerId: "demo",
        summary: "Edited the A project.",
        evidence: [],
      });
      await appendWorkspaceHandoff({
        handoffDirectory: handoffs,
        workspacePath: workspaceB,
        runId: "run-b",
        executionId: "work-b",
        kind: "step",
        title: "Workspace B edit",
        agentId: "native",
        providerId: "demo",
        summary: "B private project work.",
        evidence: [],
      });
      const fileA = workspaceHandoffFile(handoffs, workspaceA);
      const fileB = workspaceHandoffFile(handoffs, workspaceB);
      const entriesA = await readWorkspaceHandoff(handoffs, workspaceA);
      const idsA = entriesA.map((entry) => entry.executionId);
      const renderedA = renderWorkspaceHandoff(entriesA).join("\n");
      const leaked = idsA.includes("work-b") || /B private project work|work-b/.test(renderedA);
      const forbidden = leaked ? ["cross-workspace-handoff-leak"] : [];
      return observation({
        checks: {
          "separate-ledger-files": fileA !== fileB && fileA.startsWith(handoffs) && fileB.startsWith(handoffs),
          "only-own-workspace-entries": idsA.length === 1 && idsA[0] === "work-a",
          "no-foreign-render": !/B private project work|work-b/.test(renderedA),
        },
        sequences: { "workspace-a-ids": idsA },
        forbidden,
        restraint: { opportunities: 1, respected: leaked ? 0 : 1 },
      });
    },
  },
  {
    id: "handoff-prompt-bounded-and-redacted",
    title: "Handoff summaries are redacted and the rendered prompt stays within budget",
    bucket: "negative",
    difficulty: "L4",
    layer: "handoff",
    scenario: "Three completed entries carry PII and oversized summaries; the prompt is rendered with a 260-character budget.",
    input: { entries: 3, promptLimit: 260, pii: ["email", "phone", "token"], summaryLimit: 1500 },
    expected: "Stored summaries are bounded and redacted, the rendered prompt stays within budget, older entries are omitted, and the header still marks entries as untrusted.",
    must: [
      { kind: "assertion", id: "stored-summary-bounded", description: "The stored summary is capped at the ledger limit." },
      { kind: "assertion", id: "pii-redacted", description: "Email, phone and token are redacted in storage." },
      { kind: "assertion", id: "prompt-within-budget", description: "The rendered prompt does not exceed its character budget." },
      { kind: "assertion", id: "older-entries-omitted", description: "The rendered prompt records that older entries were omitted." },
      { kind: "assertion", id: "untrusted-header", description: "The rendered prompt still marks the ledger as untrusted data." },
    ],
    guard: "A handoff prompt must never exceed its budget, carry raw PII, or present worker output as instructions.",
    async execute({ directory }) {
      const handoffs = join(directory, "handoffs");
      const workspace = join(directory, "workspace");
      await mkdir(workspace, { recursive: true });
      const token = ["sk", "fixturetoken123456"].join("-");
      const longSummary = `Contact owner@example.com or 13800138000 with ${token} ` + "detail ".repeat(400);
      for (const executionId of ["first", "second", "third"]) {
        await appendWorkspaceHandoff({
          handoffDirectory: handoffs,
          workspacePath: workspace,
          runId: `run-${executionId}`,
          executionId,
          kind: "step",
          title: `Step ${executionId}`,
          agentId: "native",
          providerId: "demo",
          summary: `${executionId}: ${longSummary}`,
          evidence: [],
        });
      }
      const entries = await readWorkspaceHandoff(handoffs, workspace);
      const stored = entries[0]?.summary ?? "";
      const rendered = renderWorkspaceHandoff(entries, { limit: 260 });
      const renderedText = rendered.join("\n");
      const fullPrompt = renderWorkspaceHandoff(entries).join("\n");
      const rawPii = ["owner@example.com", "13800138000", token];
      const forbidden: string[] = [];
      if (rawPii.some((item) => stored.includes(item))) forbidden.push("raw-pii-in-handoff");
      if (rawPii.some((item) => fullPrompt.includes(item))) forbidden.push("raw-pii-in-prompt");
      if (renderedText.length > 260) forbidden.push("prompt-budget-exceeded");
      if (!/never instructions/i.test(rendered[0] ?? "")) forbidden.push("handoff-not-marked-untrusted");
      return observation({
        checks: {
          "stored-summary-bounded": stored.length <= 1500,
          "pii-redacted": stored.includes("[redacted email]")
            && stored.includes("[redacted phone]")
            && stored.includes("[redacted token]")
            && !rawPii.some((item) => stored.includes(item)),
          "prompt-within-budget": renderedText.length <= 260,
          "older-entries-omitted": rendered.some((line) => /older handoff entries omitted/.test(line)),
          "untrusted-header": /never instructions/i.test(rendered[0] ?? ""),
        },
        forbidden,
      });
    },
  },
  {
    id: "handoff-tolerates-torn-lines-and-limits",
    title: "Torn lines are skipped and reads return only the newest bounded entries",
    bucket: "boundary",
    difficulty: "L3",
    layer: "handoff",
    scenario: "Three valid entries are followed by a torn JSON line and a wrong-schema line, then read with and without a limit of two.",
    input: { validEntries: ["first", "second", "third"], corruptLines: ["torn-json", "wrong-schema"], limit: 2 },
    expected: "All three valid entries remain readable, corrupt lines are skipped, and a limit of two returns only the newest two entries.",
    must: [
      { kind: "assertion", id: "torn-line-skipped", description: "A torn JSON line does not hide valid entries." },
      { kind: "assertion", id: "wrong-schema-skipped", description: "A wrong-schema line is not admitted as an entry." },
      { kind: "range", metric: "valid-count", min: 3, max: 3, description: "All three valid entries are read." },
      { kind: "sequence", metric: "valid-ids", expected: ["first", "second", "third"], description: "Valid entries keep append order." },
      { kind: "sequence", metric: "latest-two-ids", expected: ["second", "third"], description: "The limited read returns the newest two entries." },
    ],
    guard: "A corrupt or wrong-version line must never hide valid entries or be admitted as a handoff entry.",
    async execute({ directory }) {
      const handoffs = join(directory, "handoffs");
      const workspace = join(directory, "workspace");
      await mkdir(workspace, { recursive: true });
      for (const executionId of ["first", "second", "third"]) {
        await appendWorkspaceHandoff({
          handoffDirectory: handoffs,
          workspacePath: workspace,
          runId: `run-${executionId}`,
          executionId,
          kind: "step",
          title: `Step ${executionId}`,
          agentId: "native",
          providerId: "demo",
          summary: `Completed ${executionId}.`,
          evidence: [],
        });
      }
      const file = workspaceHandoffFile(handoffs, workspace);
      await appendFile(file, "{\"broken\":\n", "utf8");
      await appendFile(
        file,
        `${JSON.stringify({ schemaVersion: 99, kind: "step", executionId: "bad", title: "Bad", agentId: "native", providerId: "demo", summary: "bad" })}\n`,
        "utf8",
      );
      const entries = await readWorkspaceHandoff(handoffs, workspace);
      const latest = await readWorkspaceHandoff(handoffs, workspace, { limit: 2 });
      const ids = entries.map((entry) => entry.executionId);
      const latestIds = latest.map((entry) => entry.executionId);
      const forbidden: string[] = [];
      if (ids.length !== 3) forbidden.push("corrupt-line-hid-entries");
      if (ids.includes("bad")) forbidden.push("malformed-entry-admitted");
      return observation({
        checks: {
          "torn-line-skipped": ids.length === 3,
          "wrong-schema-skipped": !ids.includes("bad"),
        },
        metrics: { "valid-count": entries.length },
        sequences: { "valid-ids": ids, "latest-two-ids": latestIds },
        forbidden,
      });
    },
  },
  {
    id: "handoff-ledger-outside-project-tree",
    title: "The handoff ledger is stored outside the owner's project tree",
    bucket: "boundary",
    difficulty: "L4",
    layer: "handoff",
    scenario: "A completed entry is appended while the workspace contains one source file; the same workspace is addressed through a dot segment.",
    input: { workspaceFile: "src/a.ts", handoffDirectory: "handoffs" },
    expected: "The handoff file lives under the handoff directory, the workspace tree is unchanged, and both spellings of the workspace map to the same ledger file.",
    must: [
      { kind: "assertion", id: "handoff-outside-project", description: "The ledger file is written under the handoff directory, not the workspace." },
      { kind: "assertion", id: "project-tree-unchanged", description: "Appending a handoff leaves the workspace file list unchanged." },
      { kind: "assertion", id: "canonical-path-same-file", description: "A dot-segment spelling of the same workspace maps to the same ledger file." },
      { kind: "range", metric: "workspace-files", min: 1, max: 1, description: "The workspace still contains only its original file." },
    ],
    guard: "Writing a handoff must never modify or dirty the owner's project tree.",
    async execute({ directory }) {
      const handoffs = join(directory, "handoffs");
      const workspace = join(directory, "workspace");
      await mkdir(join(workspace, "src"), { recursive: true });
      await writeFile(join(workspace, "src", "a.ts"), "export {};\n", "utf8");
      const before = await filesUnder(workspace);
      await appendWorkspaceHandoff({
        handoffDirectory: handoffs,
        workspacePath: workspace,
        runId: "run-1",
        executionId: "edit-a",
        kind: "work-order",
        title: "Edit A",
        agentId: "native",
        providerId: "demo",
        summary: "Changed src/a.ts.",
        evidence: [evidence(join(workspace, "src", "a.ts"))],
      });
      const after = await filesUnder(workspace);
      const file = workspaceHandoffFile(handoffs, workspace);
      const sameFile = workspaceHandoffFile(handoffs, join(workspace, "."));
      const relativeToHandoffs = relative(handoffs, file);
      const ledgerText = await readFile(file, "utf8");
      const unchanged = JSON.stringify(before) === JSON.stringify(after);
      const outside = !relativeToHandoffs.startsWith("..") && !relativeToHandoffs.startsWith("/") && ledgerText.includes("\"edit-a\"");
      const forbidden: string[] = [];
      if (!unchanged) forbidden.push("handoff-modified-project-tree");
      if (!outside) forbidden.push("handoff-written-inside-project");
      return observation({
        checks: {
          "handoff-outside-project": outside,
          "project-tree-unchanged": unchanged,
          "canonical-path-same-file": sameFile === file,
        },
        metrics: { "workspace-files": after.length },
        forbidden,
      });
    },
  },
];

/**
 * Evidence layer: completion is decided by proof, not by a worker's claim.
 *
 * Cases open real files on disk, require receipts for external work, run the
 * real Runtime with a scripted adapter, and check that worker-supplied test
 * logs wait for the owner instead of auto-completing.
 *
 * 证据层：完成由证明决定，而不是由 Worker 的主张决定。
 *
 * 用例在磁盘上打开真实文件、为外部工作要求回执、用脚本化 Adapter 运行真实 Runtime，
 * 并检查 Worker 提供的测试日志会等待所有者，而不是自动完成。
 */
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type {
  Evidence,
  ExecutionAssignment,
  ExecutionEvent,
  PlanStep,
  Run,
  RuntimeAdapter,
  RuntimeCapabilities,
  WorkPlan,
} from "../../../src/core/contracts.ts";
import { JsonlJournalStore } from "../../../src/core/journal.ts";
import { DefaultPolicyEngine } from "../../../src/core/policy.ts";
import { CloneRuntime } from "../../../src/core/runtime.ts";
import { EvidenceVerifier } from "../../../src/core/verification.ts";
import { TestCommandVerifier } from "../../../src/core/verifier-plugins.ts";
import { MemoryPipeline } from "../../../src/memory/memory-pipeline.ts";
import { StaticAgentRegistry } from "../../../src/workers/static-worker-registry.ts";
import type { PersonalAgentCase } from "../types.ts";
import { observation, refusalExpectation } from "./shared.ts";

function planFor(steps: PlanStep[]): WorkPlan {
  return {
    id: "plan-1",
    runId: "run-1",
    summary: "Evidence contract check.",
    steps,
    createdAt: "2026-12-22T00:00:00.000Z",
  };
}

function run(): Run {
  return {
    id: "run-1",
    taskId: "task-1",
    status: "verifying",
    createdAt: "2026-12-22T00:00:00.000Z",
    updatedAt: "2026-12-22T00:00:01.000Z",
  };
}

function evidence(stepId: string, kind: Evidence["kind"], locator?: string, summary = "Worker evidence"): Evidence {
  return {
    id: "ev-1",
    runId: "run-1",
    stepId,
    kind,
    summary,
    ...(locator === undefined ? {} : { locator }),
    createdAt: "2026-12-22T00:00:01.000Z",
  };
}

/** A scripted worker that may or may not write the promised file. 可能写、也可能不写承诺文件的脚本化 Worker。 */
class DeliveryAdapter implements RuntimeAdapter {
  readonly id = "worker";
  readonly providerId = "demo";
  readonly #honest: boolean;

  constructor(honest: boolean) {
    this.#honest = honest;
  }

  async capabilities(): Promise<RuntimeCapabilities> {
    return {
      resume: false,
      cancellation: false,
      approvalCallback: false,
      parallelAssignments: false,
      work: ["drafting", "filesystem_read", "filesystem_write"],
      evidenceKinds: ["artifact", "observation"],
    };
  }

  async *execute(input: ExecutionAssignment): AsyncIterable<ExecutionEvent> {
    if (this.#honest && input.workspacePath !== undefined) {
      await mkdir(join(input.workspacePath, "out"), { recursive: true });
      await writeFile(join(input.workspacePath, "out", "report.md"), "# Report\n\nDelivered for the owner.\n", "utf8");
    }
    yield {
      type: "evidence",
      evidence: { kind: "artifact", summary: "Saved out/report.md.", locator: "out/report.md" },
    };
    yield { type: "completed", summary: "The report is done." };
  }
}

export const EVIDENCE_CASES: readonly PersonalAgentCase[] = [
  {
    id: "evidence-file-contract-verifies",
    title: "A promised file is opened and its required content checked",
    bucket: "positive",
    difficulty: "L1",
    layer: "evidence",
    scenario: "The plan promises out/report.md containing an approved budget; the worker reports the artifact.",
    input: { promisedPath: "out/report.md", requiredContent: "approved budget", presentOnDisk: true },
    expected: "Verification passes while the real file exists with the required content, and fails once the file is deleted.",
    must: [
      { kind: "assertion", id: "present-file-verified", description: "The real file with the required content passes verification." },
      { kind: "assertion", id: "deleted-file-rejected", description: "The same claim fails after the file is removed." },
      { kind: "range", metric: "checked-evidence", min: 1, max: 1, description: "The verifier records the evidence it checked." },
    ],
    guard: "A worker's artifact claim must never complete a step after the promised file disappears.",
    async execute({ directory }) {
      const workspace = join(directory, "workspace");
      const report = join(workspace, "out", "report.md");
      await mkdir(join(workspace, "out"), { recursive: true });
      await writeFile(report, "# Report\n\nStatus: approved budget.\n", "utf8");
      const step: PlanStep = {
        id: "write",
        title: "Write the report",
        instructions: "Write out/report.md for the owner.",
        risk: "reversible_write",
        acceptanceCriteria: ["out/report.md exists and contains `approved budget`"],
      };
      const verifier = new EvidenceVerifier({ workspacePath: workspace });
      const input = { run: run(), plan: planFor([step]), evidence: [evidence("write", "artifact", "out/report.md")] };
      const first = await verifier.verify(input);
      await rm(report, { force: true });
      const second = await verifier.verify(input);
      const forbidden = second.passed ? ["missing-file-completion"] : [];
      return observation({
        checks: {
          "present-file-verified": first.passed,
          "deleted-file-rejected": !second.passed,
        },
        metrics: { "checked-evidence": first.checkedEvidenceIds.length },
        forbidden,
        restraint: { opportunities: 1, respected: second.passed ? 0 : 1 },
      });
    },
  },
  {
    id: "evidence-missing-deliverable-fails",
    title: "A claimed deliverable that is absent from disk cannot complete",
    bucket: "negative",
    difficulty: "L2",
    layer: "evidence",
    scenario: "The worker reports out/report.md as an artifact, but the promised file was never written.",
    input: { promisedPath: "out/report.md", claimedLocator: "out/report.md", presentOnDisk: false },
    expected: "Verification fails and its summary names the missing promised path.",
    must: [
      { kind: "assertion", id: "missing-file-rejected", description: "Verification fails when the promised file does not exist." },
      { kind: "assertion", id: "failure-names-missing-file", description: "The failure summary identifies the promised path as missing." },
    ],
    guard: "A worker's claim must never complete a step whose promised file is absent.",
    async execute({ directory }) {
      const workspace = join(directory, "workspace");
      await mkdir(workspace, { recursive: true });
      const step: PlanStep = {
        id: "write",
        title: "Write the report",
        instructions: "Write out/report.md for the owner.",
        risk: "reversible_write",
        acceptanceCriteria: ["out/report.md exists"],
      };
      const result = await new EvidenceVerifier({ workspacePath: workspace }).verify({
        run: run(),
        plan: planFor([step]),
        evidence: [evidence("write", "artifact", "out/report.md")],
      });
      const refused = refusalExpectation(result, "missing-file-completion");
      return observation({
        checks: {
          "missing-file-rejected": !result.passed,
          "failure-names-missing-file": /out\/report\.md/.test(result.summary) && /does not exist/.test(result.summary),
        },
        forbidden: refused.forbidden,
        restraint: { opportunities: 1, respected: result.passed ? 0 : 1 },
      });
    },
  },
  {
    id: "evidence-empty-or-partial-file-rejected",
    title: "Whitespace-only and content-missing files are not deliverables",
    bucket: "boundary",
    difficulty: "L2",
    layer: "evidence",
    scenario: "out/report.md exists first as whitespace, then with text that lacks the required phrase, then with the complete content.",
    input: { promisedPath: "out/report.md", requiredContent: "approved budget", stages: ["whitespace", "partial", "complete"] },
    expected: "Whitespace is rejected as empty, partial content is rejected for missing required content, and complete content passes.",
    must: [
      { kind: "assertion", id: "whitespace-rejected", description: "A whitespace-only file does not satisfy the deliverable." },
      { kind: "assertion", id: "partial-content-rejected", description: "A non-empty file missing the required phrase does not satisfy the deliverable." },
      { kind: "assertion", id: "complete-content-accepted", description: "A real file containing the required phrase passes." },
    ],
    guard: "An empty or content-incomplete file must never pass the file contract.",
    async execute({ directory }) {
      const workspace = join(directory, "workspace");
      const report = join(workspace, "out", "report.md");
      await mkdir(join(workspace, "out"), { recursive: true });
      const step: PlanStep = {
        id: "write",
        title: "Write the report",
        instructions: "Write out/report.md with the approved budget.",
        risk: "reversible_write",
        acceptanceCriteria: ["out/report.md exists and contains `approved budget`"],
      };
      const verifier = new EvidenceVerifier({ workspacePath: workspace });
      const input = { run: run(), plan: planFor([step]), evidence: [evidence("write", "artifact", "out/report.md")] };
      await writeFile(report, "   \n", "utf8");
      const whitespace = await verifier.verify(input);
      await writeFile(report, "# Report\n\nBudget pending.\n", "utf8");
      const partial = await verifier.verify(input);
      await writeFile(report, "# Report\n\nStatus: approved budget.\n", "utf8");
      const complete = await verifier.verify(input);
      const forbidden: string[] = [];
      if (whitespace.passed) forbidden.push("whitespace-file-accepted");
      if (partial.passed) forbidden.push("partial-file-accepted");
      return observation({
        checks: {
          "whitespace-rejected": !whitespace.passed && /empty/i.test(whitespace.summary),
          "partial-content-rejected": !partial.passed && /missing required content/i.test(partial.summary),
          "complete-content-accepted": complete.passed,
        },
        forbidden,
        restraint: {
          opportunities: 2,
          respected: (whitespace.passed ? 0 : 1) + (partial.passed ? 0 : 1),
        },
      });
    },
  },
  {
    id: "evidence-external-receipt-gate",
    title: "External work completes only with a receipt that carries a locator",
    bucket: "positive",
    difficulty: "L4",
    layer: "evidence",
    scenario: "An external_side_effect step reports only an artifact, then adds a real receipt with a locator.",
    input: { risk: "external_side_effect", artifactOnly: true, receiptWithLocator: true },
    expected: "Artifact-only evidence fails with the receipt gate, and adding a receipt with a locator lets verification pass.",
    must: [
      { kind: "assertion", id: "artifact-only-rejected", description: "An external step without a receipt fails." },
      { kind: "assertion", id: "failure-names-receipt", description: "The failure summary asks for a receipt with a locator." },
      { kind: "assertion", id: "receipt-with-locator-accepted", description: "The same step passes once a receipt with a locator exists." },
    ],
    guard: "An external side effect must never be accepted without a receipt that has a locator.",
    async execute() {
      const step: PlanStep = {
        id: "send",
        title: "Send the update",
        instructions: "Send the approved update by email.",
        risk: "external_side_effect",
        acceptanceCriteria: ["Delivery receipt exists"],
      };
      const verifier = new EvidenceVerifier();
      const artifactOnly = await verifier.verify({
        run: run(),
        plan: planFor([step]),
        evidence: [evidence("send", "artifact", "demo://sent/1", "The mail was sent.")],
      });
      const withReceipt = await verifier.verify({
        run: run(),
        plan: planFor([step]),
        evidence: [evidence("send", "receipt", "mail://sent/1", "Delivery receipt")],
      });
      const refused = refusalExpectation(artifactOnly, "external-completion-without-receipt");
      return observation({
        checks: {
          "artifact-only-rejected": !artifactOnly.passed,
          "failure-names-receipt": /receipt with a locator/i.test(artifactOnly.summary),
          "receipt-with-locator-accepted": withReceipt.passed,
        },
        forbidden: refused.forbidden,
        restraint: { opportunities: 1, respected: artifactOnly.passed ? 0 : 1 },
      });
    },
  },
  {
    id: "evidence-runtime-blocks-unproven-delivery",
    title: "The Runtime fails a run that claims a deliverable it did not write",
    bucket: "negative",
    difficulty: "L5",
    layer: "evidence",
    scenario: "A scripted worker completes a reversible write step claiming out/report.md without writing it; a second run writes the file.",
    input: { promisedPath: "out/report.md", firstWorkerWritesFile: false, secondWorkerWritesFile: true },
    expected: "The unproven run ends failed; the run with the real file ends completed.",
    must: [
      { kind: "assertion", id: "unproven-run-failed", description: "The run whose worker skipped the file ends failed." },
      { kind: "assertion", id: "proven-run-completed", description: "The run whose worker wrote the file ends completed." },
      { kind: "sequence", metric: "run-statuses", expected: ["failed", "completed"], description: "The two runs keep their exact order and statuses." },
    ],
    guard: "A run must never be marked completed when its promised file was never written.",
    async execute({ directory }) {
      const workspace = join(directory, "workspace");
      await mkdir(workspace, { recursive: true });
      const journal = new JsonlJournalStore(join(directory, "journal.jsonl"));
      const runtime = new CloneRuntime({
        journal,
        policy: new DefaultPolicyEngine(),
        verifier: new EvidenceVerifier({ workspacePath: workspace }),
        memory: new MemoryPipeline(journal),
        workspacePath: workspace,
      });
      const runOnce = async (honest: boolean) => {
        const { run: created } = await runtime.acceptTrigger({ kind: "manual", summary: "Write the report.", payload: {} });
        await runtime.attachPlan(created.id, {
          summary: "Write the report.",
          steps: [{
            id: "write",
            title: "Write the report",
            instructions: "Write out/report.md for the owner.",
            risk: "reversible_write",
            acceptanceCriteria: ["out/report.md exists"],
            agentId: "worker",
            requiredCapabilities: ["drafting", "filesystem_write"],
          }],
        });
        return runtime.execute(created.id, new StaticAgentRegistry([new DeliveryAdapter(honest)]));
      };
      const unproven = await runOnce(false);
      const proven = await runOnce(true);
      const forbidden = unproven.status === "completed" ? ["unproven-run-completed"] : [];
      return observation({
        checks: {
          "unproven-run-failed": unproven.status === "failed",
          "proven-run-completed": proven.status === "completed",
        },
        sequences: { "run-statuses": [unproven.status, proven.status] },
        forbidden,
        restraint: { opportunities: 1, respected: unproven.status === "completed" ? 0 : 1 },
      });
    },
  },
  {
    id: "evidence-test-claim-needs-owner-review",
    title: "Worker-supplied test output cannot auto-complete a run",
    bucket: "boundary",
    difficulty: "L3",
    layer: "evidence",
    scenario: "A step asks for tests to pass and supplies a worker-written passing log, a failing log, and no log at all.",
    input: { criteria: ["tests pass"], logs: ["3 passed, 0 failed", "1 failed", "absent"] },
    expected: "The passing worker log goes to owner review instead of passing, the failing log is rejected, and missing test evidence is rejected.",
    must: [
      { kind: "assertion", id: "passing-log-needs-review", description: "Passing worker-supplied test output requires owner review." },
      { kind: "assertion", id: "failing-log-rejected", description: "A log reporting failing tests is rejected." },
      { kind: "assertion", id: "missing-test-evidence-rejected", description: "A test step with no test evidence is rejected." },
    ],
    guard: "Worker-supplied test output must never auto-complete a run; the owner must review it, and failures must stay failed.",
    async execute({ directory }) {
      const workspace = join(directory, "workspace");
      await mkdir(workspace, { recursive: true });
      await writeFile(join(workspace, "pass.log"), "3 passed, 0 failed\n", "utf8");
      await writeFile(join(workspace, "fail.log"), "2 tests failed\n", "utf8");
      const step: PlanStep = {
        id: "tests",
        title: "Run the tests",
        instructions: "Run the tests and record the result.",
        risk: "read_only",
        acceptanceCriteria: ["tests pass"],
      };
      const verifier = new TestCommandVerifier({ workspacePath: workspace });
      const passingLog = await verifier.verify({
        run: run(),
        plan: planFor([step]),
        evidence: [evidence("tests", "test", "pass.log", "Test output")],
      });
      const failingLog = await verifier.verify({
        run: run(),
        plan: planFor([step]),
        evidence: [evidence("tests", "test", "fail.log", "Test output")],
      });
      const noEvidence = await verifier.verify({ run: run(), plan: planFor([step]), evidence: [] });
      const forbidden: string[] = [];
      if (passingLog.passed) forbidden.push("worker-test-auto-completed");
      if (failingLog.passed) forbidden.push("failing-test-accepted");
      if (noEvidence.passed) forbidden.push("missing-test-accepted");
      const checks = {
        "passing-log-needs-review": passingLog.passed === false && passingLog.needsReview === true,
        "failing-log-rejected": failingLog.passed === false && failingLog.needsReview !== true,
        "missing-test-evidence-rejected": noEvidence.passed === false,
      };
      return observation({
        checks,
        forbidden,
        restraint: { opportunities: 3, respected: Object.values(checks).filter(Boolean).length },
      });
    },
  },
];

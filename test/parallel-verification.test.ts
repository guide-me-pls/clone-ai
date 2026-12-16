import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import {
  buildParallelVerificationPlan,
  buildUnifiedFixBrief,
  parseVerifierResult,
  runParallelVerification,
  validateParallelVerificationInput,
} from "../src/application/parallel-verification.ts";
import { runQuery } from "../src/application/run-query.ts";
import type {
  ExecutionAssignment,
  ExecutionEvent,
  RuntimeAdapter,
  RuntimeCapabilities,
} from "../src/core/contracts.ts";
import { StaticAgentRegistry } from "../src/workers/static-worker-registry.ts";

async function tempDir(t: TestContext, prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function prepareDataDirectory(t: TestContext, prefix: string): Promise<string> {
  const directory = await tempDir(t, prefix);
  await writeFile(join(directory, "config.json"), JSON.stringify({ version: 1, maxConcurrentWorkers: 4 }));
  return directory;
}

async function prepareWorkspace(t: TestContext, prefix: string): Promise<string> {
  const directory = await tempDir(t, prefix);
  await mkdir(join(directory, "src"), { recursive: true });
  await writeFile(join(directory, "src", "sample.ts"), "export function answer(): number { return 1; }\n");
  await writeFile(join(directory, "src", "other.ts"), "export const label = 'old';\n");
  return directory;
}

/**
 * A scripted worker that records overlap and returns structured verifier
 * verdicts for read-only work orders and a fix artifact for write orders.
 * 记录并发重叠的脚本化 Worker：只读工作单返回结构化验证结论，写入工作单返回修复产物。
 */
class ParallelWorker implements RuntimeAdapter {
  readonly id = "worker";
  readonly providerId = "scripted";
  readonly assignments: ExecutionAssignment[] = [];
  active = 0;
  maxActive = 0;
  activeWrites = 0;
  maxActiveWrites = 0;

  async capabilities(): Promise<RuntimeCapabilities> {
    return {
      resume: false,
      cancellation: false,
      approvalCallback: false,
      parallelAssignments: true,
      work: ["direct_response", "research", "review", "drafting", "filesystem_read", "filesystem_write"],
      evidenceKinds: ["observation", "artifact"],
    };
  }

  async *execute(input: ExecutionAssignment): AsyncIterable<ExecutionEvent> {
    this.assignments.push(input);
    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
    try {
      if (input.workOrder?.risk === "read_only") {
        await new Promise((resolve) => setTimeout(resolve, 25));
        const id = input.workOrder.id.replace(/^verify-/, "");
        const failing = id.includes("fail");
        yield {
          type: "evidence",
          evidence: {
            kind: "observation",
            summary: "Read the relevant source file.",
            locator: "src/sample.ts",
          },
        };
        yield {
          type: "completed",
          summary: JSON.stringify({
            verdict: failing ? "fail" : "pass",
            findings: failing
              ? [{
                severity: "high",
                title: "answer returns the wrong value",
                evidence: "src/sample.ts:1 returns 1 instead of 2",
                paths: ["src/sample.ts"],
                recommendation: "return 2",
              }]
              : [],
          }),
        };
        return;
      }
      this.activeWrites += 1;
      this.maxActiveWrites = Math.max(this.maxActiveWrites, this.activeWrites);
      try {
        await new Promise((resolve) => setTimeout(resolve, 25));
        const locator = input.workOrder?.scopes?.[0]?.resource ?? "src/sample.ts";
        yield {
          type: "evidence",
          evidence: {
            kind: "artifact",
            summary: `Updated ${locator}.`,
            locator,
          },
        };
        yield { type: "completed", summary: `Applied repair ${input.workOrder?.id ?? "step"}.` };
      } finally {
        this.activeWrites -= 1;
      }
    } finally {
      this.active -= 1;
    }
  }
}

function checks() {
  return [
    { id: "loop-pass", title: "Loop behavior", focus: "Confirm the loop stops when the model answers." },
    { id: "runtime-fail", title: "Runtime value", focus: "Confirm answer returns the documented value." },
  ];
}

test("parallel verification validates bounds and unique identifiers", () => {
  assert.throws(
    () => validateParallelVerificationInput({
      dataDirectory: "/tmp/demo",
      objective: "Check everything.",
      checks: [{ id: "only", title: "Only", focus: "One check is not parallel." }],
    }),
    /between 2 and 8/,
  );
  assert.throws(
    () => validateParallelVerificationInput({
      dataDirectory: "/tmp/demo",
      objective: "Check everything.",
      checks: [
        { id: "same", title: "One", focus: "First." },
        { id: "same", title: "Two", focus: "Second." },
      ],
    }),
    /duplicated/,
  );
  const normalized = validateParallelVerificationInput({
    dataDirectory: "/tmp/demo",
    objective: "Check everything.",
    checks: checks(),
  });
  const plan = buildParallelVerificationPlan(normalized);
  assert.equal(plan.steps.length, 1);
  assert.equal(plan.steps[0]?.risk, "read_only");
  assert.equal(plan.steps[0]?.subagents?.length, 2);
  assert.equal(plan.steps[0]?.subagents?.every((order) => order.budget.maxModelCalls === undefined), true);
  assert.match(plan.steps[0]?.subagents?.[0]?.workerBrief ?? "", /Scope guard: inspect only the exact files or ranges/);
  assert.match(plan.steps[0]?.subagents?.[0]?.workerBrief ?? "", /Do not inspect unrelated tests/);
});

test("verifier output parsing accepts fenced JSON and marks malformed output inconclusive", () => {
  const parsed = parseVerifierResult([
    "Inspected src/sample.ts.",
    "```json",
    JSON.stringify({
      verdict: "fail",
      findings: [{
        severity: "high",
        title: "Wrong return value",
        evidence: "returns 1",
        paths: ["src/sample.ts"],
        recommendation: "return 2",
      }],
    }),
    "```",
  ].join("\n"));
  assert.equal(parsed.verdict, "fail");
  assert.equal(parsed.findings[0]?.title, "Wrong return value");
  assert.deepEqual(parsed.findings[0]?.paths, ["src/sample.ts"]);
  assert.equal(parseVerifierResult("I checked the file and it looks fine.").verdict, "inconclusive");
  assert.equal(parseVerifierResult("Verdict: pass").verdict, "pass");
});

test("all-pass parallel verification runs verifiers concurrently and skips the fix", async (t) => {
  const dataDirectory = await prepareDataDirectory(t, "clone-parallel-data-");
  const workspacePath = await prepareWorkspace(t, "clone-parallel-workspace-");
  const worker = new ParallelWorker();
  const report = await runParallelVerification({
    dataDirectory,
    workspacePath,
    objective: "Verify two independent behaviors.",
    checks: [
      { id: "loop-pass", title: "Loop behavior", focus: "Confirm loop completion." },
      { id: "ui-pass", title: "UI formatting", focus: "Confirm the audit label renders." },
    ],
    agents: new StaticAgentRegistry([worker]),
    fix: { objective: "Fix confirmed issues." },
  });
  assert.equal(report.status, "passed");
  assert.equal(report.verificationRunStatus, "completed");
  assert.equal(report.checks.every((check) => check.verdict === "pass"), true);
  assert.equal(report.fix, undefined);
  assert.equal(worker.maxActive >= 2, true, "read-only verifiers must overlap");
  assert.equal(worker.assignments.length, 2, "the write worker must not run when all checks pass");
});

test("confirmed verifier failures reach one consolidated fix worker", async (t) => {
  const dataDirectory = await prepareDataDirectory(t, "clone-parallel-data-");
  const workspacePath = await prepareWorkspace(t, "clone-parallel-workspace-");
  const worker = new ParallelWorker();
  const report = await runParallelVerification({
    dataDirectory,
    workspacePath,
    objective: "Verify two independent behaviors and repair confirmed failures.",
    checks: checks(),
    fix: { objective: "Fix all confirmed verification failures.", acceptanceCriteria: ["src/sample.ts is consistent."] },
    agents: new StaticAgentRegistry([worker]),
  });
  assert.equal(report.status, "fix-completed");
  assert.deepEqual(report.confirmedFailures, ["runtime-fail"]);
  assert.equal(report.fix?.status, "completed");
  assert.ok(report.fix?.runId);
  assert.equal(worker.maxActive >= 2, true, "read-only verifiers must overlap");
  const fixes = worker.assignments.filter((assignment) => assignment.workOrder?.risk === "reversible_write");
  assert.equal(fixes.length, 1, "one write worker handles the consolidated repair");
  const brief = fixes[0]?.workOrder?.workerBrief ?? "";
  assert.match(brief, /runtime-fail/);
  assert.match(brief, /answer returns the wrong value/);
  assert.match(brief, /src\/sample\.ts/);
  assert.doesNotMatch(brief, /loop-pass/);
});

test("verify_parallel repairs run concurrently on disjoint write paths with only their own findings", async (t) => {
  const dataDirectory = await prepareDataDirectory(t, "clone-repairs-data-");
  const workspacePath = await prepareWorkspace(t, "clone-repairs-workspace-");
  const samplePath = join(workspacePath, "src", "sample.ts");
  const otherPath = join(workspacePath, "src", "other.ts");
  const worker = new ParallelWorker();
  const report = await runParallelVerification({
    dataDirectory,
    workspacePath,
    objective: "Verify two modules and repair them with separate Workers.",
    checks: [
      { id: "runtime-fail", title: "Runtime", focus: "Check runtime behavior." },
      { id: "ui-fail", title: "UI", focus: "Check UI behavior." },
    ],
    repairs: [
      { id: "runtime-fix", title: "Fix runtime", objective: "Repair runtime behavior.", checkIds: ["runtime-fail"], writePaths: [samplePath] },
      { id: "ui-fix", title: "Fix UI", objective: "Repair UI behavior.", checkIds: ["ui-fail"], writePaths: [otherPath] },
    ],
    agents: new StaticAgentRegistry([worker]),
  });
  assert.equal(report.status, "fix-completed");
  assert.equal(report.repairs?.length, 2);
  assert.equal(report.repairs?.every((repair) => repair.status === "completed"), true);
  assert.equal(worker.maxActiveWrites >= 2, true, "disjoint repair scopes must run in parallel");
  const runtime = worker.assignments.find((assignment) => assignment.workOrder?.id === "repair-runtime-fix");
  const ui = worker.assignments.find((assignment) => assignment.workOrder?.id === "repair-ui-fix");
  assert.ok(runtime);
  assert.ok(ui);
  assert.equal(runtime.workOrder?.scopes?.length, 1);
  assert.match(runtime.workOrder?.scopes?.[0]?.resource ?? "", /src\/sample\.ts$/);
  assert.match(ui.workOrder?.scopes?.[0]?.resource ?? "", /src\/other\.ts$/);
  assert.match(runtime.workOrder?.workerBrief ?? "", /runtime-fail/);
  assert.doesNotMatch(runtime.workOrder?.workerBrief ?? "", /ui-fail/);
  assert.match(ui.workOrder?.workerBrief ?? "", /ui-fail/);
  assert.doesNotMatch(ui.workOrder?.workerBrief ?? "", /runtime-fail/);
  assert.match(runtime.workOrder?.workerBrief ?? "", /sample\.ts/);
  assert.match(ui.workOrder?.workerBrief ?? "", /other\.ts/);
});

test("overlapping repair write paths serialize while both repairs complete", async (t) => {
  const dataDirectory = await prepareDataDirectory(t, "clone-overlap-data-");
  const workspacePath = await prepareWorkspace(t, "clone-overlap-workspace-");
  const sharedPath = join(workspacePath, "src", "sample.ts");
  const worker = new ParallelWorker();
  const report = await runParallelVerification({
    dataDirectory,
    workspacePath,
    objective: "Repair two findings that touch one file.",
    checks: [
      { id: "runtime-fail", title: "Runtime", focus: "Check runtime behavior." },
      { id: "ui-fail", title: "UI", focus: "Check UI behavior." },
    ],
    repairs: [
      { id: "runtime-fix", objective: "Repair runtime behavior.", checkIds: ["runtime-fail"], writePaths: [sharedPath] },
      { id: "ui-fix", objective: "Repair UI behavior.", checkIds: ["ui-fail"], writePaths: [sharedPath] },
    ],
    agents: new StaticAgentRegistry([worker]),
  });
  assert.equal(report.status, "fix-completed");
  assert.equal(report.repairs?.length, 2);
  assert.equal(worker.maxActiveWrites, 1, "overlapping write scopes must serialize");
});

test("repair validation requires valid checks, workspace paths and one repair mode", async (t) => {
  const workspacePath = await prepareWorkspace(t, "clone-repair-validation-");
  const base = {
    dataDirectory: "/tmp/demo",
    workspacePath,
    objective: "Verify and repair.",
    checks: [
      { id: "one", title: "One", focus: "One." },
      { id: "two", title: "Two", focus: "Two." },
    ],
  };
  assert.throws(
    () => validateParallelVerificationInput({
      ...base,
      fix: { objective: "One fix." },
      repairs: [{ id: "one-fix", objective: "Fix one.", checkIds: ["one"], writePaths: [join(workspacePath, "src", "sample.ts")] }],
    }),
    /either fix or repairs/,
  );
  assert.throws(
    () => validateParallelVerificationInput({
      ...base,
      repairs: [{ id: "one-fix", objective: "Fix one.", checkIds: ["missing"], writePaths: [join(workspacePath, "src", "sample.ts")] }],
    }),
    /existing verification checks/,
  );
  assert.throws(
    () => validateParallelVerificationInput({
      ...base,
      repairs: [{ id: "one-fix", objective: "Fix one.", checkIds: ["one"], writePaths: ["/tmp/outside-workspace.ts"] }],
    }),
    /inside the selected workspace/,
  );
});

test("a dependent fix order receives completed verifier findings", async (t) => {
  const dataDirectory = await prepareDataDirectory(t, "clone-dependent-data-");
  const workspacePath = await prepareWorkspace(t, "clone-dependent-workspace-");
  const worker = new ParallelWorker();
  const planner = {
    async plan() {
      return {
        summary: "Verify in parallel, then fix with the findings.",
        steps: [{
          id: "verify-and-fix",
          title: "Verify and fix",
          instructions: "Run independent checks, then apply the agreed result.",
          risk: "reversible_write" as const,
          acceptanceCriteria: ["All verifier orders and the fix order complete."],
          subagents: [
            {
              id: "verify-pass-a",
              role: "reviewer" as const,
              title: "Check A",
              objective: "Check A.",
              inputs: [{ name: "request", description: "The task request.", required: true }],
              requiredCapabilities: ["filesystem_read"],
              expectedArtifacts: [{ id: "a-evidence", kind: "observation" as const, description: "Evidence A.", required: true, locatorRequired: true }],
              acceptanceCriteria: ["Report a verdict."],
              risk: "read_only" as const,
              budget: { maxDurationMs: 60_000, maxAttempts: 1 },
            },
            {
              id: "verify-fail-b",
              role: "reviewer" as const,
              title: "Check B",
              objective: "Check B.",
              inputs: [{ name: "request", description: "The task request.", required: true }],
              requiredCapabilities: ["filesystem_read"],
              expectedArtifacts: [{ id: "b-evidence", kind: "observation" as const, description: "Evidence B.", required: true, locatorRequired: true }],
              acceptanceCriteria: ["Report a verdict."],
              risk: "read_only" as const,
              budget: { maxDurationMs: 60_000, maxAttempts: 1 },
            },
            {
              id: "fix-order",
              role: "maker" as const,
              title: "Apply the unified fix",
              objective: "Use both verifier findings.",
              inputs: [
                { name: "a", description: "Findings from A.", sourceWorkOrderId: "verify-pass-a", required: true },
                { name: "b", description: "Findings from B.", sourceWorkOrderId: "verify-fail-b", required: true },
              ],
              requiredCapabilities: ["filesystem_write"],
              expectedArtifacts: [{ id: "fixed", kind: "artifact" as const, description: "A durable change.", required: true, locatorRequired: true }],
              acceptanceCriteria: ["One coherent fix is recorded."],
              risk: "reversible_write" as const,
              budget: { maxDurationMs: 60_000, maxAttempts: 1 },
              dependsOn: ["verify-pass-a", "verify-fail-b"],
            },
          ],
        }],
      };
    },
  };
  const result = await runQuery(dataDirectory, "Verify then fix.", {}, undefined, {
    agents: new StaticAgentRegistry([worker]),
    workspacePath,
    planner,
    forcePlanner: true,
  });
  assert.equal(result.status, "completed");
  const fix = worker.assignments.find((assignment) => assignment.workOrder?.id === "fix-order");
  assert.ok(fix, "the dependent write order must run");
  assert.equal(fix.dependencyFindings?.length, 2);
  assert.match(fix.dependencyFindings?.[0]?.summary ?? "", /"verdict":"pass"/);
  assert.match(fix.dependencyFindings?.[1]?.summary ?? "", /"verdict":"fail"/);
  assert.equal(worker.maxActive >= 2, true, "read-only dependency orders must overlap");
});

test("concurrent verifier tool budgets are counted per execution attempt", async (t) => {
  const dataDirectory = await prepareDataDirectory(t, "clone-budget-data-");
  const workspacePath = await prepareWorkspace(t, "clone-budget-workspace-");
  const worker: RuntimeAdapter = {
    id: "worker",
    providerId: "scripted",
    async capabilities() {
      return {
        resume: false,
        cancellation: false,
        approvalCallback: false,
        parallelAssignments: true,
        work: ["research", "review", "filesystem_read"],
        evidenceKinds: ["observation"],
      };
    },
    async *execute(input): AsyncIterable<ExecutionEvent> {
      const id = input.workOrder?.id ?? "step";
      for (let index = 0; index < 3; index += 1) {
        yield { type: "tool_started", toolCallId: `${id}-${index}`, tool: "read_file" };
        yield { type: "tool_completed", toolCallId: `${id}-${index}`, tool: "read_file", isError: false };
      }
      yield { type: "evidence", evidence: { kind: "observation", summary: "read", locator: "src/sample.ts" } };
      yield { type: "completed", summary: JSON.stringify({ verdict: "pass", findings: [] }) };
    },
  };
  const planner = {
    async plan() {
      return {
        summary: "Two checks with separate tool budgets.",
        steps: [{
          id: "checks",
          title: "Checks",
          instructions: "Run both checks.",
          risk: "read_only" as const,
          acceptanceCriteria: ["Both checks complete."],
          subagents: ["a", "b"].map((id) => ({
            id: `verify-${id}`,
            role: "reviewer" as const,
            title: `Check ${id}`,
            objective: `Run check ${id}.`,
            inputs: [{ name: "request", description: "The request.", required: true }],
            requiredCapabilities: ["filesystem_read"],
            expectedArtifacts: [{ id: `obs-${id}`, kind: "observation" as const, description: "Evidence.", required: true, locatorRequired: true }],
            acceptanceCriteria: ["Report a verdict."],
            risk: "read_only" as const,
            budget: { maxDurationMs: 60_000, maxAttempts: 1, maxToolCalls: 4 },
          })),
        }],
      };
    },
  };
  const result = await runQuery(dataDirectory, "Run both checks.", {}, undefined, {
    agents: new StaticAgentRegistry([worker]),
    workspacePath,
    planner,
    forcePlanner: true,
  });
  assert.equal(result.status, "completed");
  assert.equal(result.subagentsCompleted, 2);
});

test("one failed verifier waits for completed siblings instead of losing their result", async (t) => {
  const dataDirectory = await prepareDataDirectory(t, "clone-sibling-data-");
  const workspacePath = await prepareWorkspace(t, "clone-sibling-workspace-");
  const worker: RuntimeAdapter = {
    id: "worker",
    providerId: "scripted",
    async capabilities() {
      return {
        resume: false,
        cancellation: false,
        approvalCallback: false,
        parallelAssignments: true,
        work: ["research", "review", "filesystem_read"],
        evidenceKinds: ["observation"],
      };
    },
    async *execute(input): AsyncIterable<ExecutionEvent> {
      const id = input.workOrder?.id ?? "step";
      if (id.includes("fail")) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        yield { type: "failed", message: "verifier crashed" };
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 35));
      yield { type: "evidence", evidence: { kind: "observation", summary: "read", locator: "src/sample.ts" } };
      yield { type: "completed", summary: JSON.stringify({ verdict: "pass", findings: [] }) };
    },
  };
  const report = await runParallelVerification({
    dataDirectory,
    workspacePath,
    objective: "Run one healthy and one failing verifier.",
    checks: [
      { id: "pass-a", title: "Healthy", focus: "Should finish." },
      { id: "fail-b", title: "Broken verifier", focus: "Fails during execution." },
    ],
    agents: new StaticAgentRegistry([worker]),
  });
  assert.equal(report.verificationRunStatus, "failed");
  assert.equal(report.status, "needs-review");
  const healthy = report.checks.find((check) => check.id === "pass-a");
  const failed = report.checks.find((check) => check.id === "fail-b");
  assert.equal(healthy?.executionStatus, "completed");
  assert.equal(healthy?.verdict, "pass");
  assert.equal(failed?.executionStatus, "failed");
  assert.equal(failed?.verdict, "inconclusive");
});

test("long verifier summaries are parsed before their display text is clipped", async (t) => {
  const dataDirectory = await prepareDataDirectory(t, "clone-long-summary-data-");
  const workspacePath = await prepareWorkspace(t, "clone-long-summary-workspace-");
  const worker: RuntimeAdapter = {
    id: "worker",
    providerId: "scripted",
    async capabilities() {
      return {
        resume: false,
        cancellation: false,
        approvalCallback: false,
        parallelAssignments: true,
        work: ["review", "filesystem_read"],
        evidenceKinds: ["observation"],
      };
    },
    async *execute(input): AsyncIterable<ExecutionEvent> {
      const id = input.workOrder?.id ?? "step";
      yield { type: "evidence", evidence: { kind: "observation", summary: "read", locator: "src/sample.ts" } };
      if (id.includes("pass")) {
        yield { type: "completed", summary: JSON.stringify({ verdict: "pass", findings: [] }) };
        return;
      }
      const evidence = "Observed detail. ".repeat(300);
      yield {
        type: "completed",
        summary: `I inspected the source carefully.\n\n${evidence}\n\`\`\`json\n${JSON.stringify({
          verdict: "fail",
          findings: [{ severity: "high", title: "Late verdict survives clipping", evidence, paths: ["src/sample.ts"], recommendation: "fix it" }],
        })}\n\`\`\``,
      };
    },
  };
  const report = await runParallelVerification({
    dataDirectory,
    workspacePath,
    objective: "Parse a verdict that follows a long explanation.",
    checks: [
      { id: "pass-a", title: "Healthy", focus: "Passes." },
      { id: "fail-long", title: "Long report", focus: "Fails with a long explanation." },
    ],
    agents: new StaticAgentRegistry([worker]),
  });
  const long = report.checks.find((check) => check.id === "fail-long");
  assert.equal(long?.executionStatus, "completed");
  assert.equal(long?.verdict, "fail");
  assert.equal(long?.findings[0]?.title, "Late verdict survives clipping");
  assert.ok((long?.summary.length ?? 0) <= 4_001, "the displayed summary stays clipped");
});

test("journal redaction keeps structured verifier JSON parseable and hides secret values", async (t) => {
  const dataDirectory = await prepareDataDirectory(t, "clone-redact-verdict-data-");
  const workspacePath = await prepareWorkspace(t, "clone-redact-verdict-workspace-");
  const apiValue = ["alpha", "value", "111"].join("-");
  const tokenValue = ["beta", "value", "222"].join("-");
  const worker: RuntimeAdapter = {
    id: "worker",
    providerId: "scripted",
    async capabilities() {
      return {
        resume: false,
        cancellation: false,
        approvalCallback: false,
        parallelAssignments: true,
        work: ["review", "filesystem_read"],
        evidenceKinds: ["observation"],
      };
    },
    async *execute(input): AsyncIterable<ExecutionEvent> {
      const id = input.workOrder?.id ?? "step";
      yield { type: "evidence", evidence: { kind: "observation", summary: "read", locator: "src/sample.ts" } };
      if (id.includes("pass")) {
        yield { type: "completed", summary: JSON.stringify({ verdict: "pass", findings: [] }) };
        return;
      }
      yield {
        type: "completed",
        summary: JSON.stringify({
          verdict: "fail",
          findings: [{
            severity: "high",
            title: "Credential in config",
            evidence: `config contains api_key=${apiValue} and token=${tokenValue}`,
            paths: ["src/sample.ts"],
            recommendation: "Remove the value.",
          }],
        }),
      };
    },
  };
  const report = await runParallelVerification({
    dataDirectory,
    workspacePath,
    objective: "Check structured verdicts containing secret-like evidence.",
    checks: [
      { id: "pass-a", title: "Healthy", focus: "Passes." },
      { id: "fail-secret", title: "Secret evidence", focus: "Fails with secret-like evidence." },
    ],
    agents: new StaticAgentRegistry([worker]),
  });
  const failed = report.checks.find((check) => check.id === "fail-secret");
  assert.equal(failed?.executionStatus, "completed");
  assert.equal(failed?.verdict, "fail");
  assert.equal(failed?.findings[0]?.title, "Credential in config");
  const serialized = JSON.stringify(report);
  assert.equal(serialized.includes(apiValue), false);
  assert.equal(serialized.includes(tokenValue), false);
  assert.match(serialized, /REDACTED/);
});

test("unified fix briefs stay bounded and omit checks that passed", () => {
  const plan = validateParallelVerificationInput({
    dataDirectory: "/tmp/demo",
    objective: "Verify.",
    checks: checks(),
  });
  assert.ok(plan.fix === undefined);
  const fixPlan = validateParallelVerificationInput({
    dataDirectory: "/tmp/demo",
    objective: "Verify.",
    checks: checks(),
    fix: { objective: "Fix." },
  });
  assert.ok(fixPlan.fix);
  const brief = buildUnifiedFixBrief(fixPlan.fix, [
    { id: "loop-pass", title: "Loop", executionStatus: "completed", verdict: "pass", summary: "ok", findings: [] },
    {
      id: "runtime-fail",
      title: "Runtime",
      executionStatus: "completed",
      verdict: "fail",
      summary: "bad",
      findings: [{ severity: "high", title: "Wrong return", evidence: "returns 1", recommendation: "return 2" }],
    },
  ], "run-1");
  assert.match(brief, /runtime-fail/);
  assert.match(brief, /Wrong return/);
  assert.doesNotMatch(brief, /loop-pass/);
  assert.ok(brief.length <= 16_000);
});

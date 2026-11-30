import assert from "node:assert/strict";
import test from "node:test";
import {
  buildBaseline,
  evaluateGate,
  type AuditGateRecord,
  type PolicyCase,
  type VerdictCase,
} from "../../src/eval/regression-gate.ts";

test("external audit datasets are calibrated without requiring the fixture hash", async () => {
  const verdictCases: VerdictCase[] = [{
    id: "report",
    title: "Write the report",
    plan: { steps: [{
      id: "step",
      title: "Write the report",
      instructions: "Write report.md with the summary.",
      risk: "reversible_write",
      acceptanceCriteria: ["report.md contains \"done\""],
    }] },
    workspace: { "report.md": "done\n" },
    evidence: [{ stepId: "step", kind: "artifact", summary: "Wrote report.md.", locator: "report.md" }],
    expectedVerdict: "pass",
  }];
  const policyCases: PolicyCase[] = [{
    id: "local",
    title: "Do the work",
    step: { id: "step", title: "Do the work", instructions: "Do the work.", risk: "read_only", acceptanceCriteria: [] },
    approved: false,
    authority: { version: 1, domains: {}, policies: [] },
    expectedOutcome: "allowed",
  }];
  const auditRecords: AuditGateRecord[] = [{
    runId: "run-1",
    status: "completed",
    plan: [],
    policy: [],
    executions: [],
    evidence: [],
    outcome: { status: "completed", failureStage: "none" },
    basis: { events: 1, firstSequence: 1, lastSequence: 1 },
    digest: "0".repeat(64),
    label: { verdict: "pass", labeledAt: "2026-01-01T00:00:00.000Z" },
    labelSource: "owner",
  }];
  const baseline = await buildBaseline({ verdictCases, policyCases, auditDatasetHash: "fixture-hash" });
  const input = { verdictCases, policyCases, auditRecords, baseline, auditDatasetHash: "external-hash" };

  const fixture = await evaluateGate({ ...input, auditFixture: true });
  assert.ok(fixture.failures.some((failure) => failure.kind === "dataset_changed"));
  const defaultReport = await evaluateGate(input);
  assert.ok(defaultReport.failures.some((failure) => failure.kind === "dataset_changed"));
  const external = await evaluateGate({ ...input, auditFixture: false });
  assert.equal(external.failures.some((failure) => failure.kind === "dataset_changed"), false);
  assert.equal(external.failures.some((failure) => failure.kind === "threshold" && failure.scope === "audit"), false);
  assert.equal(external.audit.labelSource, "owner");
  assert.equal(external.passed, true);
});

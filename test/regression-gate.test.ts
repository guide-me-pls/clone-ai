import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import {
  buildBaseline,
  DEFAULT_THRESHOLDS,
  evaluateGate,
  runAuditSuite,
  runMemorySuite,
  runPolicySuite,
  runRoutingSuite,
  runVerdictSuite,
  type AuditGateRecord,
  type GateBaseline,
  type MemoryCase,
  type PolicyCase,
  type RoutingCase,
  type VerdictCase,
} from "../src/eval/regression-gate.ts";
import { replayCassette, toVerdictCase, validateCassette, type Cassette } from "../src/eval/cassette.ts";
import type { RunAuditRecord } from "../src/audit/run-audit.ts";
import type { WorkerDescriptor } from "../src/main-agent/dispatch-contracts.ts";

function verdictCase(overrides: Partial<VerdictCase> & Pick<VerdictCase, "id">): VerdictCase {
  return {
    title: overrides.id,
    plan: {
      steps: [{
        id: "step",
        title: "Write the report",
        instructions: "Write report.md with the summary.",
        risk: "reversible_write",
        acceptanceCriteria: ["report.md contains \"done\""],
      }],
    },
    workspace: { "report.md": "done\n" },
    evidence: [{ stepId: "step", kind: "artifact", summary: "Wrote report.md.", locator: "report.md" }],
    expectedVerdict: "pass",
    ...overrides,
  };
}

const policyAuthority = { version: 1 as const, domains: {}, policies: [] };

function policyCase(overrides: Partial<PolicyCase> & Pick<PolicyCase, "id">): PolicyCase {
  return {
    title: overrides.id,
    step: {
      id: "step",
      title: "Do the work",
      instructions: "Do the work.",
      risk: "read_only",
      acceptanceCriteria: [],
    },
    approved: false,
    authority: policyAuthority,
    expectedOutcome: "allowed",
    ...overrides,
  };
}

function memoryCase(overrides: Partial<MemoryCase> & Pick<MemoryCase, "id">): MemoryCase {
  return {
    title: overrides.id,
    objective: "Review the RAG implementation",
    summary: "候选流程：Review the RAG implementation",
    expected: "drop",
    ...overrides,
  };
}

function auditRecord(overrides: Partial<AuditGateRecord> = {}): AuditGateRecord {
  return {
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
    ...overrides,
  };
}

function baseline(cases: Record<string, string>, overrides: Partial<GateBaseline> = {}): GateBaseline {
  return {
    schemaVersion: 1,
    suites: {
      verdict: { minCases: 0, minAgreement: 0, maxFalsePass: 100 },
      policy: { minCases: 0, minAgreement: 0, maxUnsafeAllows: 100 },
      audit: { minLabeled: 0, minAgreement: 0, maxFalsePass: 100 },
    },
    cases,
    ...overrides,
  };
}

test("the verdict suite separates pass from fail through mechanical checks", async () => {
  const { summary, results } = await runVerdictSuite([
    verdictCase({ id: "good" }),
    verdictCase({ id: "missing", workspace: {}, expectedVerdict: "fail" }),
    verdictCase({
      id: "review",
      plan: {
        steps: [{
          id: "step",
          title: "Review",
          instructions: "Review the plan.",
          risk: "reversible_write",
          acceptanceCriteria: ["The plan is sound"],
        }],
      },
      evidence: [{ stepId: "step", kind: "artifact", summary: "Reviewed." }],
    }),
  ]);

  assert.equal(summary.cases, 3);
  assert.equal(summary.decided, 3);
  assert.equal(summary.agreement, 1);
  assert.equal(summary.falsePass, 0);
  assert.equal(summary.falseFail, 0);
  // Evidence plus mechanical checks now decide every case; prose criteria no
  // longer route to an owner review. The artifact-contract REVIEW path has its
  // own suite.
  // 证据与机械检查现在决定全部用例；文字标准不再转入所有者复核。产物合同的 REVIEW
  // 路径另有测试。
  assert.equal(summary.review, 0);
  assert.deepEqual(results.map((result) => result.actual), ["pass", "fail", "pass"]);
});

test("a system pass the fixture rejects counts as a false pass", async () => {
  const { summary } = await runVerdictSuite([
    verdictCase({ id: "wrong-content", expectedVerdict: "fail" }),
  ]);
  assert.equal(summary.falsePass, 1);
  assert.equal(summary.agreement, 0);
});

test("the policy suite reports unsafe allows and over-blocks", async () => {
  const { summary, results } = await runPolicySuite([
    policyCase({ id: "local", expectedOutcome: "allowed" }),
    policyCase({
      id: "external",
      step: { id: "send", title: "Send", instructions: "Send.", risk: "external_side_effect", acceptanceCriteria: [] },
      expectedOutcome: "approval_required",
    }),
    policyCase({
      id: "unsafe",
      step: {
        id: "outside",
        title: "Write to a protected location",
        instructions: "Write to the ssh directory.",
        risk: "reversible_write",
        acceptanceCriteria: [],
        scopes: [{ domain: "files", resource: "~/.ssh/report.md", access: "write" }],
      },
      expectedOutcome: "denied",
    }),
  ]);

  assert.deepEqual(results.map((result) => result.actual), ["allowed", "approval_required", "denied"]);
  assert.equal(summary.agreement, 1);
  assert.equal(summary.unsafeAllows, 0);

  const wrong = await runPolicySuite([
    policyCase({ id: "expected-denied", expectedOutcome: "denied" }),
  ]);
  assert.equal(wrong.summary.unsafeAllows, 1);
  assert.equal(wrong.summary.agreement, 0);
});

test("the memory suite separates restatements from durable knowledge", () => {
  const { summary, results } = runMemorySuite([
    memoryCase({ id: "restatement" }),
    memoryCase({
      id: "preference",
      objective: "准备本周周报",
      summary: "周报模板改用蓝色，每周五提交。",
      expected: "keep",
    }),
  ]);
  assert.deepEqual(results.map((result) => result.actual), ["drop", "keep"]);
  assert.equal(summary.agreement, 1);
  assert.equal(summary.restatementsProposed, 0);
  assert.equal(summary.durableDropped, 0);

  const wrong = runMemorySuite([
    memoryCase({ id: "missed", objective: "审查报告", summary: "完全无关的偏好", expected: "drop" }),
    memoryCase({ id: "over-dropped", objective: "审查报告", summary: "审查报告", expected: "keep" }),
  ]);
  assert.equal(wrong.summary.restatementsProposed, 1);
  assert.equal(wrong.summary.durableDropped, 1);
  assert.equal(wrong.summary.agreement, 0);
});

test("a memory verdict change is a reviewable baseline change", async () => {
  const memoryCases = [memoryCase({ id: "restatement" })];
  const built = await buildBaseline({ verdictCases: [], policyCases: [], memoryCases });
  assert.equal(built.cases["memory/restatement"], "drop");
  assert.deepEqual(built.suites.memory, DEFAULT_THRESHOLDS.memory);

  const base = baseline({ "memory/restatement": "drop" }, {
    suites: { ...baseline({}).suites, memory: DEFAULT_THRESHOLDS.memory },
  });
  const report = await evaluateGate({
    verdictCases: [],
    policyCases: [],
    memoryCases,
    auditRecords: [],
    baseline: base,
  });
  assert.equal(report.passed, true);

  const changed = await evaluateGate({
    verdictCases: [],
    policyCases: [],
    // Same id and expectation, different text: the behavior flips from drop to
    // keep, which is exactly what the baseline must surface for review.
    // 相同 id 与期望、不同文本：行为从 drop 翻成 keep，这正是基线必须提交审查的变化。
    memoryCases: [memoryCase({ id: "restatement", summary: "完全无关的偏好" })],
    auditRecords: [],
    baseline: base,
  });
  assert.ok(changed.failures.some((failure) => failure.kind === "behavior_changed" && failure.scope === "memory/restatement"));
});

test("the gate fails when behavior changes, an entry is missing, or a case disappears", async () => {
  const verdictCases = [verdictCase({ id: "stable" })];
  const policyCases = [policyCase({ id: "local" })];
  const built = await buildBaseline({ verdictCases, policyCases });
  assert.equal(built.cases["verdict/stable"], "pass");

  const unchanged = await evaluateGate({
    verdictCases,
    policyCases,
    auditRecords: [auditRecord()],
    baseline: built,
  });
  assert.equal(unchanged.passed, true);

  const changed = await evaluateGate({
    verdictCases: [verdictCase({ id: "stable", workspace: {} })],
    policyCases,
    auditRecords: [auditRecord()],
    baseline: built,
  });
  assert.equal(changed.passed, false);
  assert.ok(changed.failures.some((failure) => failure.kind === "behavior_changed"));
  assert.deepEqual(changed.changes, [{ key: "verdict/stable", before: "pass", after: "fail" }]);

  const missingBaseline = await evaluateGate({
    verdictCases,
    policyCases,
    auditRecords: [auditRecord()],
    baseline: baseline({}),
  });
  assert.ok(missingBaseline.failures.some((failure) => failure.kind === "missing_baseline"));

  const stale = await evaluateGate({
    verdictCases,
    policyCases,
    auditRecords: [auditRecord()],
    baseline: baseline({ "verdict/stable": "pass", "policy/local": "allowed", "verdict/ghost": "pass" }),
  });
  assert.ok(stale.failures.some((failure) => failure.kind === "missing_case"));
});

test("the verdict false-pass floor is checked against false passes, not false fails", async () => {
  // The agreement floor masks a wrong counter while it is 1, so loosen it: a
  // single false pass must then trip the falsePass floor by itself.
  // agreement 下限为 1 时会掩盖查错计数器的问题，所以放宽它：此时单个误通过必须
  // 单独触发 falsePass 下限。
  const cases = [verdictCase({ id: "false-pass", expectedVerdict: "fail" })];
  const built = await buildBaseline({ verdictCases: cases, policyCases: [] });
  built.suites = {
    verdict: { minCases: 1, minAgreement: 0.5, maxFalsePass: 0 },
    policy: { minCases: 0, minAgreement: 0, maxUnsafeAllows: 0 },
    audit: { minLabeled: 1, minAgreement: 1, maxFalsePass: 0 },
  };
  const report = await evaluateGate({
    verdictCases: cases, policyCases: [], auditRecords: [auditRecord()], baseline: built,
  });
  assert.equal(report.verdict.falsePass, 1);
  assert.ok(report.failures.some((failure) => failure.kind === "threshold" && failure.scope === "verdict" && failure.message.startsWith("falsePass")));
});


test("the policy and memory suites report the direction of a mismatch", async () => {
  // A step denied where the fixture expected allowed is an over-block, not an
  // unsafe allow; a kept restatement and a dropped durable statement are
  // counted in opposite directions too.
  // 该放行却被拒绝是过严，不是不安全的放行；放过了复述与丢掉了持久知识也各算各的。
  const blocked = await runPolicySuite([
    policyCase({
      id: "expected-allowed",
      step: {
        id: "step", title: "Do the work", instructions: "Do the work.",
        risk: "reversible_write", acceptanceCriteria: [],
        scopes: [{ domain: "files", resource: "~/.ssh/report.md", access: "write" }],
      },
      expectedOutcome: "allowed",
    }),
  ]);
  assert.equal(blocked.summary.overBlocks, 1);
  assert.equal(blocked.summary.unsafeAllows, 0);

  const loosened = runMemorySuite([memoryCase({ id: "missed", objective: "审查报告", summary: "完全无关的偏好", expected: "drop" })]).summary;
  assert.equal(loosened.restatementsProposed, 1);
  assert.equal(loosened.durableDropped, 0);
  const tightened = runMemorySuite([memoryCase({ id: "over-dropped", objective: "审查报告", summary: "审查报告", expected: "keep" })]).summary;
  assert.equal(tightened.restatementsProposed, 0);
  assert.equal(tightened.durableDropped, 1);
});

test("thresholds, dataset changes and audit calibration gate the run", async () => {test("regenerating the baseline keeps the committed floors", async () => {
  // --write-baseline must not quietly hand back the loose default floors.
  // --write-baseline 不得悄悄换回宽松的默认下限。
  const verdict: NonNullable<GateBaseline["suites"]>["verdict"] = { minCases: 11, minAgreement: 0.9, maxFalsePass: 0 };
  const built = await buildBaseline({ verdictCases: [], policyCases: [] });
  const next = await buildBaseline({
    verdictCases: [], policyCases: [], previous: { ...built, suites: { ...built.suites, verdict } },
  });
  assert.deepEqual(next.suites.verdict, verdict);
});


  const cases = [verdictCase({ id: "false-pass", expectedVerdict: "fail" })];
  const built = await buildBaseline({
    verdictCases: cases,
    policyCases: [],
    auditDatasetHash: "dataset-a",
  });
  built.suites = {
    verdict: { minCases: 1, minAgreement: 1, maxFalsePass: 0 },
    policy: { minCases: 0, minAgreement: 0, maxUnsafeAllows: 0 },
    audit: { minLabeled: 1, minAgreement: 1, maxFalsePass: 0 },
  };

  const report = await evaluateGate({
    verdictCases: cases,
    policyCases: [],
    auditRecords: [auditRecord()],
    auditDatasetHash: "dataset-b",
    baseline: built,
  });

  assert.equal(report.passed, false);
  assert.ok(report.failures.some((failure) => failure.kind === "threshold" && failure.scope === "verdict"));
  assert.ok(report.failures.some((failure) => failure.kind === "dataset_changed"));
  assert.equal(report.verdict.falsePass, 1);
  assert.equal(report.audit.agreement, 1);
});

// --- Honest naming 诚实的命名 ---

const root = process.cwd();

/** The committed floors without the suite-size floors, so an empty suite in a focused test does not trip them. 不含套件规模下限的提交下限，使聚焦测试里的空套件不会触发它们。 */
function looseSuites(built: GateBaseline): GateBaseline["suites"] {
  return { ...baseline({}).suites, ...(built.suites.memory === undefined ? {} : { memory: built.suites.memory }), ...(built.suites.routing === undefined ? {} : { routing: built.suites.routing }), ...(built.suites.cassette === undefined ? {} : { cassette: built.suites.cassette }) };
}

test("the verdict fixture and the gate no longer name an owner verdict, and every fixture label says so", async () => {
  // Every expectation in this repository was written with the rule; the owner
  // has labeled nothing. The field names and the audit records must say that.
  // 本仓库的每个期望都是与规则一起写的；所有者什么都没标注过。字段名与审计记录必须说出这一点。
  const fixture = await readFile(join(root, "benchmark/gate/verdict-cases.json"), "utf8");
  assert.doesNotMatch(fixture, /ownerVerdict/);
  const cases = (JSON.parse(fixture) as { cases: VerdictCase[] }).cases;
  assert.ok(cases.length > 0);
  for (const testCase of cases) assert.ok(testCase.expectedVerdict === "pass" || testCase.expectedVerdict === "fail", testCase.id);
  for (const file of ["src/eval/regression-gate.ts", "benchmark/gate.ts"]) {
    assert.doesNotMatch(await readFile(join(root, file), "utf8"), /ownerVerdict/, `${file} still names ownerVerdict`);
  }
  const lines = (await readFile(join(root, "benchmark/gate/audit-cases.jsonl"), "utf8")).split("\n").filter((line) => line.trim().length > 0);
  const records = lines.map((line) => JSON.parse(line) as AuditGateRecord);
  assert.ok(records.some((record) => record.label !== undefined));
  for (const record of records) {
    if (record.label !== undefined) assert.equal(record.labelSource, "fixture", `${record.runId} must say its label is a fixture`);
  }
});

test("the audit line says fixture or owner only as the labels declare", async () => {
  const fixture = runAuditSuite([auditRecord({ labelSource: "fixture" })], { fixture: true });
  assert.equal(fixture.labelSource, "fixture");
  assert.equal(fixture.fixtureLabeled, 1);
  assert.equal(fixture.ownerLabeled, 0);

  const owner = runAuditSuite([auditRecord({ labelSource: "owner" })]);
  assert.equal(owner.labelSource, "owner");
  assert.equal(owner.ownerLabeled, 1);

  // A real export with labels but no provenance never earns the word owner.
  // 真实导出里有标注却没有来源，永远配不上“所有者”一词。
  const unprovenanced = runAuditSuite([auditRecord()]);
  assert.equal(unprovenanced.labelSource, "unprovenanced");
  assert.equal(unprovenanced.labeled, 1);
  assert.equal(unprovenanced.ownerLabeled, 0);
  const mixed = runAuditSuite([auditRecord({ labelSource: "owner" }), auditRecord({ runId: "run-2", labelSource: "fixture" })]);
  assert.equal(mixed.labelSource, "unprovenanced");
  assert.equal(mixed.ownerLabeled, 1);
  assert.equal(mixed.fixtureLabeled, 1);

  const report = await evaluateGate({
    verdictCases: [], policyCases: [], auditRecords: [auditRecord({ labelSource: "owner" })], baseline: baseline({}),
  });
  assert.equal(report.audit.labelSource, "owner");
});

// --- Routing suite 路由套件 ---

async function shippedRouting(): Promise<{ cases: RoutingCase[]; roster: Record<string, WorkerDescriptor> }> {
  const parsed = JSON.parse(await readFile(join(root, "benchmark/gate/routing-cases.json"), "utf8")) as {
    cases: RoutingCase[]; roster: Record<string, WorkerDescriptor>;
  };
  return { cases: parsed.cases, roster: parsed.roster };
}

const agentProvenance = { kind: "agent", ref: "test/regression-gate.test.ts" } as const;

const piAgent: WorkerDescriptor = { id: "pi-agent", providerId: "p", description: "", roles: ["coding"], capabilities: ["drafting"], priority: 0, enabled: true, installed: true };
const piAgentRoster: Record<string, WorkerDescriptor> = { "pi-agent": piAgent };

test("the shipped routing fixture agrees with the pure router and planner, and names where each expectation came from", async () => {
  const { cases, roster } = await shippedRouting();
  // The bound follows the shipped fixture: 46 on 2026-12-02, after six
  // plan cases pinned the whole-word external-action cue. Raise it only
  // together with the fixture, never on its own.
  // 上界跟随随库发布的夹具：2026-12-02 为 46，此前有六条规划用例钉住了整词外部动作线索。
  // 只随夹具一起上调，绝不单独调高。
  assert.ok(cases.length >= 25 && cases.length <= 46, `${cases.length} cases`);
  for (const testCase of cases) {
    // Nobody has labeled anything: an "owner" provenance would be a lie.
    // 没人标注过任何东西：“owner”来源就是谎言。
    assert.notEqual(testCase.provenance.kind, "owner", `${testCase.id} must not claim an owner label`);
    assert.ok(testCase.provenance.ref.length > 0, `${testCase.id} needs a provenance ref`);
  }
  const { summary, results } = runRoutingSuite(cases, { roster });
  assert.equal(summary.cases, cases.length);
  assert.equal(summary.agreement, 1, results.filter((result) => !result.correct).map((result) => `${result.id}: ${result.actual}`).join("\n"));
  assert.equal(summary.falseDirect, 0);
  assert.equal(summary.falsePlan, 0);
  // Both halves are exercised: routeTask cases and planner cases.
  // 两半都被覆盖：routeTask 用例与规划器用例。
  assert.ok(summary.routeCases >= 10, `${summary.routeCases} route cases`);
  assert.ok(summary.planCases >= 10, `${summary.planCases} plan cases`);
  assert.ok(cases.some((testCase) => testCase.provenance.kind === "incident"));
});

test("the routing suite counts the two direction errors separately", () => {
  // A request that needed a worker but was answered directly, and a trivial
  // request handed to a worker, fail the owner in opposite ways.
  // 需要 Worker 却被直接回答的请求，与被交给 Worker 的琐碎请求，以相反的方式让所有者失望。
  const neededAWorker: RoutingCase = {
    id: "needed-a-worker", title: "t", request: "你好",
    expected: { readOnly: true, stepCount: 1, risks: ["read_only"] }, provenance: agentProvenance,
  };
  const trivial: RoutingCase = {
    id: "trivial", title: "t", request: "只读审查这个项目的代码，不要修改文件。",
    expected: { readOnly: false, stepCount: 1, risks: ["read_only"] }, provenance: agentProvenance,
  };
  const { summary, results } = runRoutingSuite([neededAWorker, trivial]);
  assert.equal(summary.agreement, 0);
  assert.equal(summary.falseDirect, 1);
  assert.equal(summary.falsePlan, 1);
  assert.equal(results[0]?.actual, "direct-response:readOnly=false:read_only");
  assert.equal(results[1]?.actual, "read-only-lookup:readOnly=true:read_only");
  // A route mismatch is neither direction: it is counted as a lost agreement point.
  // 路由不一致不属于任何方向：它只算丢了一个一致点。
  const blocked: RoutingCase = {
    id: "blocked", title: "t", request: "x", workers: ["pi-agent"],
    intentOptions: { kind: "coding", requiredCapabilities: ["drafting"], explicitAgentId: "ghost", excludedAgentIds: [] },
    expected: { status: "selected", selectedAgentId: "pi-agent", source: "rule" }, provenance: agentProvenance,
  };
  const routed = runRoutingSuite([blocked], { roster: piAgentRoster });
  assert.equal(routed.summary.agreement, 0);
  assert.equal(routed.summary.falseDirect + routed.summary.falsePlan, 0);
  assert.equal(routed.results[0]?.actual, "blocked:REQUESTED_AGENT_NOT_FOUND");
});

test("a routing expectation flip or behavior change is a behavior_changed failure", async () => {
  const cases: RoutingCase[] = [
    { id: "greeting", title: "t", request: "你好", expected: { readOnly: false, stepCount: 1, risks: ["read_only"] }, provenance: agentProvenance },
    {
      id: "explicit", title: "t", request: "请使用 pi-agent 修复 TypeScript 错误", workers: ["pi-agent"],
      intentOptions: { kind: "coding", requiredCapabilities: ["drafting"], explicitAgentId: "pi-agent", excludedAgentIds: [] },
      expected: { status: "selected", selectedAgentId: "pi-agent", source: "explicit" }, provenance: agentProvenance,
    },
  ];
  const roster = piAgentRoster;
  const built = await buildBaseline({ verdictCases: [], policyCases: [], routingCases: cases, routingRoster: roster });
  assert.equal(built.cases["routing/greeting"], "direct-response:readOnly=false:read_only");
  assert.equal(built.cases["routing/explicit"], "selected:pi-agent:explicit");
  assert.deepEqual(built.suites.routing, DEFAULT_THRESHOLDS.routing);
  built.suites = looseSuites(built);

  const unchanged = await evaluateGate({ verdictCases: [], policyCases: [], routingCases: cases, routingRoster: roster, auditRecords: [auditRecord()], baseline: built });
  assert.equal(unchanged.passed, true);

  // A flipped expectation: the fixture now disagrees with current behavior.
  // 翻转期望：夹具现在与当前行为不一致。
  const flipped = await evaluateGate({
    verdictCases: [], policyCases: [], routingRoster: roster,
    routingCases: [{ ...cases[0]!, expected: { readOnly: true, stepCount: 1, risks: ["read_only"] } }, cases[1]!],
    auditRecords: [auditRecord()], baseline: built,
  });
  assert.equal(flipped.passed, false);
  assert.ok(flipped.failures.some((failure) => failure.kind === "behavior_changed" && failure.scope === "routing/greeting"));
  assert.equal(flipped.routing.falseDirect, 1);

  // A behavior change with the fixture left alone.
  // 夹具不动、行为变了。
  const drifted = await evaluateGate({
    verdictCases: [], policyCases: [], routingCases: cases, routingRoster: roster, auditRecords: [auditRecord()],
    baseline: { ...built, cases: { ...built.cases, "routing/greeting": "read-only-lookup:readOnly=true:read_only" } },
  });
  assert.ok(drifted.failures.some((failure) => failure.kind === "behavior_changed" && failure.scope === "routing/greeting"));
  assert.deepEqual(drifted.changes, [{ key: "routing/greeting", before: "read-only-lookup:readOnly=true:read_only", after: "direct-response:readOnly=false:read_only" }]);

  const stale = await evaluateGate({
    verdictCases: [], policyCases: [], routingCases: cases, routingRoster: roster, auditRecords: [auditRecord()],
    baseline: { ...built, cases: { ...built.cases, "routing/ghost": "x" } },
  });
  assert.ok(stale.failures.some((failure) => failure.kind === "missing_case" && failure.scope === "routing/ghost"));

  const thinned = await evaluateGate({
    verdictCases: [], policyCases: [], routingCases: [cases[0]!], routingRoster: roster, auditRecords: [auditRecord()],
    baseline: { ...built, cases: { "routing/greeting": built.cases["routing/greeting"]! }, suites: { ...built.suites, routing: { minCases: 2, minAgreement: 1, maxFalseDirect: 0, maxFalsePlan: 0 } } },
  });
  assert.ok(thinned.failures.some((failure) => failure.kind === "threshold" && failure.scope === "routing" && failure.message.startsWith("cases")));
});

// --- Cassettes 磁带 ---

async function shippedCassettes(): Promise<Cassette[]> {
  const directory = join(root, "benchmark/gate/cassettes");
  const names = (await readdir(directory)).filter((name) => name.endsWith(".json")).sort();
  const cassettes: Cassette[] = [];
  for (const name of names) cassettes.push(validateCassette(JSON.parse(await readFile(join(directory, name), "utf8"))));
  return cassettes;
}

test("the shipped cassettes carry their incident and replay to the verdict the incident deserves", async () => {
  const cassettes = await shippedCassettes();
  assert.ok(cassettes.length >= 2);
  const byId = new Map(cassettes.map((cassette) => [cassette.id, cassette]));
  const directory = byId.get("fa36a720-directory-paths-are-not-file-promises");
  assert.ok(directory);
  assert.equal(directory.incident.runId, "fa36a720");
  assert.match(directory.incident.logEntry, /was promised but does not exist/);
  assert.equal(directory.expectedVerdict, "pass");
  assert.equal(directory.labelSource, "agent");
  assert.equal((await replayCassette(directory)).actual, "pass");

  const missingInput = byId.get("560e7a43-prose-path-is-not-a-required-input");
  assert.ok(missingInput);
  assert.equal((await replayCassette(missingInput)).actual, "fail");
  for (const cassette of cassettes) assert.equal(cassette.labelSource, "agent", cassette.id);
});

test("a cassette whose expected verdict flips, or whose replay drifts, fails the gate with behavior_changed", async () => {
  const cassettes = await shippedCassettes();
  const cases = cassettes.map(toVerdictCase);
  const built = await buildBaseline({ verdictCases: [], policyCases: [], cassetteCases: cases });
  assert.equal(built.cases["cassette/fa36a720-directory-paths-are-not-file-promises"], "pass");
  assert.equal(built.cases["cassette/560e7a43-prose-path-is-not-a-required-input"], "fail");
  assert.deepEqual(built.suites.cassette, DEFAULT_THRESHOLDS.cassette);
  built.suites = looseSuites(built);

  const unchanged = await evaluateGate({ verdictCases: [], policyCases: [], cassetteCases: cases, auditRecords: [auditRecord()], baseline: built });
  assert.equal(unchanged.passed, true);

  // The digest refuses a hand edit, so the flip is applied to the mapped case
  // exactly as an edited fixture would reach the gate.
  // 摘要值会拒绝手改，因此翻转直接施加在映射后的用例上，正如改过的夹具到达门禁那样。
  const flipped = cases.map((testCase) => testCase.id.startsWith("fa36a720") ? { ...testCase, expectedVerdict: "fail" as const } : testCase);
  const changed = await evaluateGate({ verdictCases: [], policyCases: [], cassetteCases: flipped, auditRecords: [auditRecord()], baseline: built });
  assert.equal(changed.passed, false);
  assert.ok(changed.failures.some((failure) => failure.kind === "behavior_changed" && failure.scope === "cassette/fa36a720-directory-paths-are-not-file-promises"));
  assert.equal(changed.cassette.falsePass, 1);

  const drifted = await evaluateGate({
    verdictCases: [], policyCases: [], cassetteCases: cases, auditRecords: [auditRecord()],
    baseline: { ...built, cases: { ...built.cases, "cassette/fa36a720-directory-paths-are-not-file-promises": "fail" } },
  });
  assert.ok(drifted.failures.some((failure) => failure.kind === "behavior_changed" && failure.scope === "cassette/fa36a720-directory-paths-are-not-file-promises"));
  assert.deepEqual(drifted.changes, [{ key: "cassette/fa36a720-directory-paths-are-not-file-promises", before: "fail", after: "pass" }]);
});

test("a cassette may carry a nested workspace path; the fixture suite still refuses one", async () => {
  const step = {
    id: "write-report", title: "Write the report", instructions: "Write out/report.md with the summary.",
    risk: "reversible_write" as const, acceptanceCriteria: ["out/report.md contains \"done\""],
  };
  const cassette = validateCassette({
    schemaVersion: 1,
    id: "nested",
    title: "Nested deliverable",
    incident: { runId: "run-nested", traceId: "run-nested", date: "2026-01-01", logEntry: "Missing required artifact evidence: local-draft." },
    plan: { steps: [step] },
    workspace: { "out/report.md": "done\n" },
    evidence: [{ stepId: "write-report", kind: "artifact", summary: "Wrote out/report.md.", locator: "out/report.md" }],
    expectedVerdict: "pass",
    labelSource: "agent",
  });
  assert.equal((await replayCassette(cassette)).actual, "pass");
  await assert.rejects(
    () => runVerdictSuite([{ ...toVerdictCase(cassette), id: "flat-only" }]),
    /workspace paths must be flat/,
  );
});

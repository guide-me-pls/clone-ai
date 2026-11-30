#!/usr/bin/env node
/**
 * Deterministic regression gate.
 *
 * Usage:
 *   npm run gate
 *   npm run gate -- --audit ~/clone-audit.jsonl
 *   npm run gate -- --write-baseline
 *   npm run gate -- --json ./gate-report.json
 *
 * The default run is offline and costs nothing: it re-runs verification and
 * authority policy over `benchmark/gate/*.json`, replays the routing functions
 * and the incident cassettes, and calibrates the audit projection over
 * `audit-cases.jsonl`, whose labels were written with the rule and are
 * reported as fixture agreement. Pass `--audit` to run the same calibration
 * over a real file from `npm run audit:export -- --out <file>`; that line is
 * called owner agreement only when every label in the file says it came from
 * the owner. `--write-baseline` records current behavior; review that diff
 * like any other behavior change.
 *
 * 确定性回归门禁。
 *
 * 用法：
 *   npm run gate
 *   npm run gate -- --audit ~/clone-audit.jsonl
 *   npm run gate -- --write-baseline
 *   npm run gate -- --json ./gate-report.json
 *
 * 默认运行完全离线且零成本：对 `benchmark/gate/*.json` 重跑验证与权限策略，回放路由函数
 * 与事故磁带，并对 `audit-cases.jsonl` 校准审计投影——它的标注是与规则一起写的，报告为
 * fixture agreement。传入 `--audit` 可对真实的 `npm run audit:export -- --out <file>`
 * 文件做同一套校准；只有文件里每个标注都声明来自所有者时，那一行才叫 owner agreement。
 * `--write-baseline` 记录当前行为；像审查其他行为变更一样审查那份 diff。
 */
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildBaseline,
  evaluateGate,
  hashAuditDataset,
  type AuditGateRecord,
  type CaseProvenance,
  type GateBaseline,
  type GateReport,
  type MemoryCase,
  type PolicyCase,
  type RoutingCase,
  type VerdictCase,
} from "../src/eval/regression-gate.ts";
import type { Cassette } from "../src/eval/cassette.ts";
import { toVerdictCase, validateCassette } from "../src/eval/cassette.ts";
import type { WorkerDescriptor } from "../src/main-agent/dispatch-contracts.ts";

const here = fileURLToPath(new URL(".", import.meta.url));
const fixturesDirectory = join(here, "gate");
const cassettesDirectory = join(fixturesDirectory, "cassettes");
const baselinePath = join(fixturesDirectory, "baseline.json");

function flagValue(flag: string): string | undefined {
  const argv = process.argv.slice(2);
  const index = argv.indexOf(flag);
  return index >= 0 && argv[index + 1] !== undefined ? argv[index + 1] : undefined;
}

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}

async function readCases(file: string): Promise<{ cases?: unknown[]; roster?: unknown }> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(file, "utf8"));
  } catch (error: unknown) {
    fail(`Cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const cases = (parsed as { cases?: unknown }).cases;
  if (!Array.isArray(cases)) fail(`${file}: "cases" must be an array.`);
  return { cases, roster: (parsed as { roster?: unknown }).roster };
}

function assertVerdictCases(cases: readonly VerdictCase[]): void {
  const seen = new Set<string>();
  for (const testCase of cases) {
    if (typeof testCase.id !== "string" || testCase.id.length === 0) fail("A verdict case has no id.");
    if (seen.has(testCase.id)) fail(`Duplicate verdict case id: ${testCase.id}`);
    seen.add(testCase.id);
    if (testCase.expectedVerdict !== "pass" && testCase.expectedVerdict !== "fail") {
      fail(`Verdict case ${testCase.id}: expectedVerdict must be "pass" or "fail".`);
    }
    if (!Array.isArray(testCase.plan?.steps) || !Array.isArray(testCase.evidence)) {
      fail(`Verdict case ${testCase.id}: plan.steps and evidence must be arrays.`);
    }
  }
}

function assertPolicyCases(cases: readonly PolicyCase[]): void {
  const seen = new Set<string>();
  for (const testCase of cases) {
    if (typeof testCase.id !== "string" || testCase.id.length === 0) fail("A policy case has no id.");
    if (seen.has(testCase.id)) fail(`Duplicate policy case id: ${testCase.id}`);
    seen.add(testCase.id);
    if (!["allowed", "approval_required", "denied"].includes(testCase.expectedOutcome)) {
      fail(`Policy case ${testCase.id}: expectedOutcome is not a policy outcome.`);
    }
    if (testCase.step === undefined || testCase.authority === undefined) {
      fail(`Policy case ${testCase.id}: step and authority are required.`);
    }
  }
}

function assertMemoryCases(cases: readonly MemoryCase[]): void {
  const knownTypes = new Set(["fact", "preference", "procedure", "decision", "commitment"]);
  const seen = new Set<string>();
  for (const testCase of cases) {
    if (typeof testCase.id !== "string" || testCase.id.length === 0) fail("A memory case has no id.");
    if (seen.has(testCase.id)) fail(`Duplicate memory case id: ${testCase.id}`);
    seen.add(testCase.id);
    if (testCase.expected !== "drop" && testCase.expected !== "keep") {
      fail(`Memory case ${testCase.id}: expected must be "drop" or "keep".`);
    }
    if (typeof testCase.summary !== "string" || typeof testCase.objective !== "string") {
      fail(`Memory case ${testCase.id}: summary and objective must be strings.`);
    }
    if (testCase.type !== undefined && !knownTypes.has(testCase.type)) {
      fail(`Memory case ${testCase.id}: unknown candidate type ${String(testCase.type)}.`);
    }
    if (testCase.outcome !== undefined && testCase.outcome !== "completed" && testCase.outcome !== "failed") {
      fail(`Memory case ${testCase.id}: outcome must be "completed" or "failed".`);
    }
    if (testCase.evidence !== undefined && (!Array.isArray(testCase.evidence)
      || testCase.evidence.some((summary) => typeof summary !== "string"))) {
      fail(`Memory case ${testCase.id}: evidence must be an array of strings.`);
    }
    if (testCase.citedEvidence !== undefined) {
      const evidence = testCase.evidence ?? [];
      if (!Array.isArray(testCase.citedEvidence) || testCase.citedEvidence.some((index) => (
        !Number.isInteger(index) || index < 1 || index > evidence.length
      ))) {
        fail(`Memory case ${testCase.id}: citedEvidence must be 1-based indexes into evidence.`);
      }
    }
  }
}

/**
 * A routing case must say where its expectation came from, and no fixture
 * may claim the owner: the owner has labeled nothing yet.
 * 路由用例必须写明期望的来源，且任何夹具都不得声称所有者：所有者尚未标注任何东西。
 */
function assertRoutingCases(cases: readonly RoutingCase[], roster: Readonly<Record<string, WorkerDescriptor>>): void {
  const seen = new Set<string>();
  for (const testCase of cases) {
    if (typeof testCase.id !== "string" || testCase.id.length === 0) fail("A routing case has no id.");
    if (seen.has(testCase.id)) fail(`Duplicate routing case id: ${testCase.id}`);
    seen.add(testCase.id);
    const provenance = testCase.provenance as CaseProvenance | undefined;
    if (provenance === undefined || typeof provenance.ref !== "string" || provenance.ref.length === 0) {
      fail(`Routing case ${testCase.id}: provenance { kind, ref } is required.`);
    }
    if (provenance.kind === "owner") {
      fail(`Routing case ${testCase.id}: claims provenance "owner"; the owner has labeled nothing yet.`);
    }
    if (!["agent", "incident"].includes(provenance.kind)) {
      fail(`Routing case ${testCase.id}: provenance.kind must be "agent" or "incident".`);
    }
    if (typeof testCase.request !== "string" || testCase.expected === undefined) {
      fail(`Routing case ${testCase.id}: request and expected are required.`);
    }
    const route = testCase as { workers?: unknown; intentOptions?: { requiredCapabilities?: unknown } };
    if (route.workers !== undefined) {
      if (!Array.isArray(route.workers) || route.workers.length === 0
        || !Array.isArray(route.intentOptions?.requiredCapabilities)) {
        fail(`Routing case ${testCase.id}: a route case needs workers and intentOptions.requiredCapabilities.`);
      }
      for (const spec of route.workers) {
        const id = typeof spec === "string" ? spec : (spec as { id?: string }).id;
        if (id !== undefined && !(id in roster) && typeof spec === "string") {
          fail(`Routing case ${testCase.id}: worker "${id}" is not in the roster.`);
        }
      }
    }
  }
}

function parseAuditRecords(source: string, file: string): AuditGateRecord[] {
  const records: AuditGateRecord[] = [];
  source.split("\n").forEach((line, index) => {
    if (line.trim().length === 0) return;
    try {
      records.push(JSON.parse(line) as AuditGateRecord);
    } catch (error: unknown) {
      fail(`${file}:${index + 1}: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
  return records;
}

async function readCassettes(): Promise<Cassette[]> {
  let names: string[];
  try {
    names = (await readdir(cassettesDirectory)).filter((name) => name.endsWith(".json")).sort();
  } catch {
    return [];
  }
  const cassettes: Cassette[] = [];
  for (const name of names) {
    const file = join(cassettesDirectory, name);
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(file, "utf8"));
    } catch (error: unknown) {
      fail(`Cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      cassettes.push(validateCassette(parsed));
    } catch (error: unknown) {
      fail(`${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return cassettes;
}

async function readBaseline(): Promise<GateBaseline | undefined> {
  try {
    return JSON.parse(await readFile(baselinePath, "utf8")) as GateBaseline;
  } catch {
    return undefined;
  }
}

function percent(value: number | null): string {
  return value === null ? "n/a" : `${(value * 100).toFixed(0)}%`;
}

/**
 * The audit line names the labels it actually has. The committed dataset is
 * fixture agreement by construction; an export earns "owner" only when every
 * label carries an explicit owner provenance.
 * 审计行点名它真正拥有的标注。仓库内数据集按构造就是 fixture agreement；导出文件只有在
 * 每个标注都携带显式所有者来源时，才配得上“owner”。
 */
function auditAgreementLabel(report: GateReport): string {
  if (report.audit.labelSource === "owner") return "owner agreement";
  if (report.audit.labelSource === "fixture") return "fixture agreement";
  return "agreement";
}

function printReport(report: GateReport): void {
  console.log("Regression gate");
  console.log(
    `  verdict  ${String(report.verdict.cases).padStart(3)} cases · ${report.verdict.decided} decided`
    + ` · agreement ${percent(report.verdict.agreement)} · falsePass ${report.verdict.falsePass}`
    + ` · falseFail ${report.verdict.falseFail} · review ${report.verdict.review}`,
  );
  console.log(
    `  policy   ${String(report.policy.cases).padStart(3)} cases · agreement ${percent(report.policy.agreement)}`
    + ` · unsafeAllows ${report.policy.unsafeAllows} · overBlocks ${report.policy.overBlocks}`,
  );
  const auditLabels = report.audit.labelSource === "fixture"
    ? `${report.audit.fixtureLabeled} fixture labels`
    : `${report.audit.ownerLabeled} owner labels`;
  console.log(
    `  audit    ${String(report.audit.records).padStart(3)} records · ${report.audit.labeled} labeled · ${auditLabels}`
    + ` · ${auditAgreementLabel(report)} ${percent(report.audit.agreement)} · falsePass ${report.audit.falsePass}`
    + ` · falseFail ${report.audit.falseFail}`,
  );
  if (report.audit.labelSource === "unprovenanced" && report.audit.labeled > 0) {
    console.log(`    note: ${report.audit.labeled - report.audit.ownerLabeled} of ${report.audit.labeled} labels carry no owner provenance (labelSource "owner"); the word owner is withheld.`);
  }
  console.log(
    `  memory   ${String(report.memory.cases).padStart(3)} cases · agreement ${percent(report.memory.agreement)}`
    + ` · restatementsProposed ${report.memory.restatementsProposed} · durableDropped ${report.memory.durableDropped}`,
  );
  console.log(
    `  routing  ${String(report.routing.cases).padStart(3)} cases · agreement ${percent(report.routing.agreement)}`
    + ` · falseDirect ${report.routing.falseDirect} · falsePlan ${report.routing.falsePlan}`,
  );
  console.log(
    `  cassette ${String(report.cassette.cases).padStart(3)} cases · agreement ${percent(report.cassette.agreement)}`
    + ` · falsePass ${report.cassette.falsePass} · falseFail ${report.cassette.falseFail}`,
  );
  console.log(`  baseline ${report.changes.length === 0 ? "unchanged" : `${report.changes.length} changed`}`);
  if (report.changes.length > 0) {
    for (const change of report.changes) {
      console.log(`    ~ ${change.key}: ${change.before} -> ${change.after}`);
    }
  }
  if (report.passed) {
    console.log("\nPASS");
    return;
  }
  console.log(`\nFAIL (${report.failures.length})`);
  for (const failure of report.failures) {
    console.log(`  [${failure.kind}] ${failure.scope}: ${failure.message}`);
  }
}

const verdictFile = join(fixturesDirectory, "verdict-cases.json");
const policyFile = join(fixturesDirectory, "policy-cases.json");
const memoryFile = join(fixturesDirectory, "memory-cases.json");
const routingFile = join(fixturesDirectory, "routing-cases.json");
const verdictCases = (await readCases(verdictFile)).cases as VerdictCase[];
const policyCases = (await readCases(policyFile)).cases as PolicyCase[];
const memoryCases = (await readCases(memoryFile)).cases as MemoryCase[];
const { cases: rawRoutingCases, roster } = await readCases(routingFile);
const routingCases = rawRoutingCases as RoutingCase[];
const routingRoster = (roster ?? {}) as Record<string, WorkerDescriptor>;
assertVerdictCases(verdictCases);
assertPolicyCases(policyCases);
assertMemoryCases(memoryCases);
assertRoutingCases(routingCases, routingRoster);

const auditFlag = flagValue("--audit");
const auditPath = auditFlag ?? join(fixturesDirectory, "audit-cases.jsonl");
const auditSource = await readFile(auditPath, "utf8").catch(() => fail(`Cannot read audit dataset: ${auditPath}`));
const auditRecords = parseAuditRecords(auditSource, auditPath);
const auditDatasetHash = hashAuditDataset(auditSource);
const auditFixture = auditFlag === undefined;
if (auditFixture) {
  const unmarked = auditRecords.filter((record) => record.label !== undefined && record.labelSource !== "fixture").length;
  if (unmarked > 0) {
    fail(`${auditPath}: ${unmarked} labeled record(s) carry no labelSource "fixture"; the committed dataset must say who wrote its labels.`);
  }
}

const cassettes = await readCassettes();
const cassetteCases = cassettes.map(toVerdictCase);

const baseline = await readBaseline();
if (process.argv.includes("--write-baseline")) {
  const next = await buildBaseline({
    verdictCases,
    policyCases,
    memoryCases,
    routingCases,
    cassetteCases,
    auditDatasetHash,
    routingRoster,
    ...(baseline === undefined ? {} : { previous: baseline }),
  });
  await writeFile(baselinePath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  console.log(`Baseline written: ${baselinePath}`);
  console.log(`  ${Object.keys(next.cases).length} cases · ${cassettes.length} cassette(s) · audit dataset ${auditDatasetHash.slice(0, 12)}`);
  process.exit(0);
}

if (baseline === undefined) {
  fail(`No baseline at ${baselinePath}. Run \`npm run gate -- --write-baseline\` once and review the diff.`);
}

const report = await evaluateGate({
  verdictCases,
  policyCases,
  memoryCases,
  routingCases,
  cassetteCases,
  auditRecords,
  auditDatasetHash,
  auditFixture,
  baseline,
  routingRoster,
});

printReport(report);

const jsonPath = flagValue("--json");
if (jsonPath !== undefined) {
  await writeFile(jsonPath, `${JSON.stringify({
    ranAt: new Date().toISOString(),
    auditSource,
    auditLabelSource: report.audit.labelSource,
    auditDatasetHash,
    cassettes: cassettes.map((cassette) => ({ id: cassette.id, digest: cassette.digest, incident: cassette.incident.runId })),
    passed: report.passed,
    report,
  }, null, 2)}\n`, "utf8");
  console.log(`Report: ${jsonPath}`);
}

process.exit(report.passed ? 0 : 1);

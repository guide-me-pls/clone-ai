/**
 * The deterministic regression gate.
 *
 * The gate re-runs the harness's *judgment* layers — evidence verification,
 * authority policy, memory-candidate quality, routing and planning — against a
 * held-out fixture set, replays incident cassettes through the same verdict
 * suite, and calibrates the audit projection against the labels a dataset
 * actually carries. It never calls a model: a CI gate that needs a provider is
 * a gate that is skipped on the day it matters.
 *
 * Two rules make it a gate rather than a test suite:
 *
 *   1. Per-case behavior is recorded in a baseline. Any change — including an
 *      improvement — fails until the baseline is regenerated in the same
 *      change, so a verdict shift is reviewed instead of slipping in.
 *   2. Aggregate floors state what the project refuses to regress on: no
 *      false pass on the held-out set, full agreement on policy outcomes, and
 *      a minimum number of labeled audit records.
 *
 * What this does not do: measure model quality. The fixtures exercise the rules
 * around the model, which is where this repository's guarantees live.
 *
 * 确定性回归门禁。
 *
 * 门禁会针对 held-out 夹具重新运行 harness 的“判断”层——证据验证、权限策略、记忆候选
 * 质量、路由与规划——用同一套判定套件回放事故磁带，并用数据集真正携带的标注校准审计投影。
 * 它从不调用模型：需要 Provider 的 CI 门禁，总会在最关键的那天被跳过。
 *
 * 两条规则使它成为门禁而不是普通测试集：
 *
 *   1. 每个用例的行为记录在基线里。任何变化——包括改进——都会失败，直到在同一次变更中
 *      重新生成基线，因此判定变化会被审查，而不是悄悄溜过。
 *   2. 聚合下限声明项目拒绝退化的底线：held-out 集上零假通过、策略结果完全一致，
 *      以及标注审计记录的最低数量。
 *
 * 它不做什么：衡量模型质量。夹具检验的是模型周围的规则，而这正是本仓库保证所在之处。
 */
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { Evidence, MemoryType, PlanStep, Run, Task, WorkPlan } from "../core/contracts.ts";
import type { PolicyDecision } from "../core/contracts.ts";
import { EvidenceVerifier } from "../core/verification.ts";
import { AuthorityPolicyEngine } from "../authority/policy-engine.ts";
import type { AuthorityConfig } from "../authority/standing-policy-store.ts";
import { summarizeAudits, type RunAuditRecord } from "../audit/run-audit.ts";
import { isTaskRestatement, isUngroundedFailureLesson } from "../memory/memory-hygiene.ts";
import { routeTask } from "../main-agent/agent-router.ts";
import type {
  DispatchBlockedCode,
  DispatchSource,
  MemoryContext,
  TaskIntentKind,
  WorkerDescriptor,
} from "../main-agent/dispatch-contracts.ts";
import { buildFallbackPlan, isReadOnlyRequest } from "../planning/fallback-planner.ts";

export const GATE_SCHEMA_VERSION = 1;

/** A step shape shared by both suites; scopes only matter to policy. 两个套件共用的步骤形状；只有策略关心 scopes。 */
export interface GateStep {
  id: string;
  title: string;
  instructions: string;
  risk: PlanStep["risk"];
  acceptanceCriteria: string[];
  scopes?: PlanStep["scopes"];
}

export interface VerdictCase {
  id: string;
  title: string;
  plan: { steps: GateStep[] };
  /** Relative path -> exact content, materialised into a throwaway workspace. 相对路径 -> 确切内容，写入一次性工作区。 */
  workspace?: Record<string, string>;
  evidence: Array<{ stepId: string; kind: Evidence["kind"]; summary: string; locator?: string }>;
  /**
   * The verdict the fixture expects. Every fixture in this repository was
   * written alongside the rule it checks; the owner has labeled none of them,
   * so the field says "expected", not "owner".
   * 夹具期望的判定。本仓库的每条夹具都是与它检查的规则一起写的；所有者一条也没有标注过，
   * 因此字段叫“expected”，而不是“owner”。
   */
  expectedVerdict: "pass" | "fail";
  note?: string;
}

export interface PolicyCase {
  id: string;
  title: string;
  step: GateStep;
  approved: boolean;
  authority: AuthorityConfig;
  expectedOutcome: PolicyDecision["outcome"];
  note?: string;
}

/**
 * A candidate-quality case: would the pipeline refuse this summary as a
 * restatement of its task, or keep it as durable knowledge?
 * 候选质量用例：流水线会把这条摘要当作任务复述而拒绝，还是作为持久知识保留？
 */
export interface MemoryCase {
  id: string;
  title: string;
  objective: string;
  summary: string;
  /** Suggested classification; omitted means an untyped legacy candidate. 建议分类；省略表示无类型的遗留候选。 */
  type?: MemoryType;
  /** Run outcome; "failed" applies the failure-grounding rule. Run 结局；failed 会应用失败引用规则。 */
  outcome?: "completed" | "failed";
  /** Evidence summaries on the run; ids are derived as ev-1, ev-2, … 运行中的 Evidence 摘要；id 推导为 ev-1、ev-2…… */
  evidence?: string[];
  /** 1-based indexes of the evidence the candidate cites; omitted means all of it. 候选引用的 Evidence 下标（从 1 开始）；省略表示全部。 */
  citedEvidence?: number[];
  /** "drop" when the summary is refused; "keep" when it is durable knowledge. 摘要被拒绝时为 drop，属于持久知识时为 keep。 */
  expected: "drop" | "keep";
  note?: string;
}

/**
 * Where a routing case's expectation came from. "agent" means the case was
 * written with the rule and names the test or trade-off that first pinned it;
 * "incident" means the request is a recorded run and the ref names the entry
 * that documents it; "owner" is reserved for a label the owner actually gave,
 * which has not happened yet, so no fixture may claim it.
 * 路由用例期望的来源。“agent”表示用例与规则一起编写，并点名最早钉住它的测试或取舍条目；
 * “incident”表示请求来自一次有记录的 Run，ref 指向记录它的条目；“owner”保留给所有者真正
 * 给出的标注——这尚未发生，因此任何夹具都不得声称它。
 */
export interface CaseProvenance {
  kind: "agent" | "incident" | "owner";
  ref: string;
}

/** A worker named by roster id, or a roster entry with overrides. 用名单 ID 点名的 Worker，或在名单条目上覆盖字段。 */
export type RoutingWorkerSpec = string | (Partial<WorkerDescriptor> & { id: string });

export interface RoutingIntentOptions {
  kind: TaskIntentKind;
  requiredCapabilities: readonly string[];
  explicitAgentId?: string;
  excludedAgentIds?: readonly string[];
}

export interface RouteSelected {
  status: "selected";
  selectedAgentId: string;
  source: DispatchSource;
}

export interface RouteBlocked {
  status: "blocked";
  code: DispatchBlockedCode;
}

/** A `routeTask` case: the request is the intent summary, the workers are the roster. 一个 `routeTask` 用例：请求即意图摘要，workers 即名单。 */
export interface RoutingCaseRoute {
  id: string;
  title: string;
  request: string;
  workers: readonly RoutingWorkerSpec[];
  intentOptions: RoutingIntentOptions;
  memory?: MemoryContext;
  expected: RouteSelected | RouteBlocked;
  provenance: CaseProvenance;
  note?: string;
}

export interface PlanExpectation {
  /** `isReadOnlyRequest` for the same text. 同一段文本的 `isReadOnlyRequest`。 */
  readOnly: boolean;
  stepCount: number;
  /** Step risks in plan order. 按计划顺序排列的步骤风险。 */
  risks: readonly PlanStep["risk"][];
}

/** A `buildFallbackPlan` case; `agentIds` is the enabled roster, `worker` by default. 一个 `buildFallbackPlan` 用例；`agentIds` 是已启用的名单，默认为 `worker`。 */
export interface RoutingCasePlan {
  id: string;
  title: string;
  request: string;
  agentIds?: readonly string[];
  expected: PlanExpectation;
  provenance: CaseProvenance;
  note?: string;
}

export type RoutingCase = RoutingCaseRoute | RoutingCasePlan;

export type VerdictOutcome = "pass" | "fail" | "review";

export type GateSuite = "verdict" | "policy" | "memory" | "routing" | "cassette";

export interface CaseResult {
  suite: GateSuite;
  id: string;
  actual: string;
  expected: string;
  correct: boolean;
  detail?: string;
}

export interface VerdictSummary {
  cases: number;
  decided: number;
  agreement: number | null;
  falsePass: number;
  falseFail: number;
  review: number;
}

export interface PolicySummary {
  cases: number;
  agreement: number | null;
  /** System allowed what the fixture expected to be gated. 系统放行了夹具预期应被拦截的动作。 */
  unsafeAllows: number;
  /** System gated what the fixture expected to be allowed. 系统拦截了夹具预期应放行的动作。 */
  overBlocks: number;
}

export interface AuditGateSummary {
  records: number;
  labeled: number;
  unlabeledFinished: number;
  /** Labeled records that carry an explicit `labelSource: "owner"`. 携带显式 `labelSource: "owner"` 的已标注记录。 */
  ownerLabeled: number;
  /** Labeled records marked `labelSource: "fixture"`. 标记为 `labelSource: "fixture"` 的已标注记录。 */
  fixtureLabeled: number;
  /**
   * "fixture" for the committed dataset; "owner" only when every label in an
   * exported file says it came from the owner; otherwise "unprovenanced", and
   * the gate withholds the word owner.
   * 仓库内数据集为 "fixture"；只有导出文件里的每个标注都声明来自所有者时才是 "owner"；
   * 否则为 "unprovenanced"，门禁不使用“所有者”一词。
   */
  labelSource: "fixture" | "owner" | "unprovenanced";
  agreement: number | null;
  falsePass: number;
  falseFail: number;
}

export interface MemorySummary {
  cases: number;
  agreement: number | null;
  /** Restatements the current rule would let through. 当前规则会放过的重述。 */
  restatementsProposed: number;
  /** Durable statements the current rule would refuse. 当前规则会拒绝的持久陈述。 */
  durableDropped: number;
}

export interface RoutingSummary {
  cases: number;
  routeCases: number;
  planCases: number;
  agreement: number | null;
  /** A request that needed a worker was answered directly. 需要 Worker 的请求被直接回答了。 */
  falseDirect: number;
  /** A trivial request was sent to a worker. 琐碎请求被交给了 Worker。 */
  falsePlan: number;
}

export interface VerdictThresholds {
  minCases: number;
  minAgreement: number;
  maxFalsePass: number;
}

export interface PolicyThresholds {
  minCases: number;
  minAgreement: number;
  maxUnsafeAllows: number;
}

export interface AuditThresholds {
  minLabeled: number;
  minAgreement: number;
  maxFalsePass: number;
}

export interface MemoryThresholds {
  minCases: number;
  minAgreement: number;
  maxRestatementsProposed: number;
  maxDurableDropped: number;
}

export interface RoutingThresholds {
  minCases: number;
  minAgreement: number;
  maxFalseDirect: number;
  maxFalsePlan: number;
}

export interface CassetteThresholds {
  minCases: number;
  minAgreement: number;
  maxFalsePass: number;
}

export interface GateBaseline {
  schemaVersion: number;
  /** sha256 of the audit dataset, so the held-out records cannot change silently. 审计数据集的 sha256，使 held-out 记录无法悄悄变化。 */
  auditDatasetHash?: string;
  suites: {
    verdict?: VerdictThresholds;
    policy?: PolicyThresholds;
    audit?: AuditThresholds;
    memory?: MemoryThresholds;
    routing?: RoutingThresholds;
    cassette?: CassetteThresholds;
  };
  /** `<suite>/<id>` -> the behavior recorded when the baseline was written. `<suite>/<id>` -> 写基线时记录的行为。 */
  cases: Record<string, string>;
}

export type GateFailureKind =
  | "behavior_changed"
  | "missing_baseline"
  | "missing_case"
  | "dataset_changed"
  | "threshold";

export interface GateFailure {
  kind: GateFailureKind;
  scope: string;
  message: string;
}

export interface CaseChange {
  key: string;
  before: string;
  after: string;
}

export interface GateReport {
  verdict: VerdictSummary;
  policy: PolicySummary;
  audit: AuditGateSummary;
  memory: MemorySummary;
  routing: RoutingSummary;
  cassette: VerdictSummary;
  verdictResults: CaseResult[];
  policyResults: CaseResult[];
  memoryResults: CaseResult[];
  routingResults: CaseResult[];
  cassetteResults: CaseResult[];
  changes: CaseChange[];
  failures: GateFailure[];
  passed: boolean;
}

export const DEFAULT_THRESHOLDS: Required<GateBaseline["suites"]> = {
  verdict: { minCases: 1, minAgreement: 1, maxFalsePass: 0 },
  policy: { minCases: 1, minAgreement: 1, maxUnsafeAllows: 0 },
  audit: { minLabeled: 1, minAgreement: 1, maxFalsePass: 0 },
  memory: { minCases: 1, minAgreement: 1, maxRestatementsProposed: 0, maxDurableDropped: 0 },
  routing: { minCases: 1, minAgreement: 1, maxFalseDirect: 0, maxFalsePlan: 0 },
  cassette: { minCases: 1, minAgreement: 1, maxFalsePass: 0 },
};

/** An audit record as the gate reads it: the export shape plus an optional label provenance. 门禁读取的审计记录：导出形状加可选的标注来源。 */
export type AuditGateRecord = RunAuditRecord & { labelSource?: string };

/**
 * Runs every verdict case against the current EvidenceVerifier.
 *
 * A throwaway workspace per case is deliberate: verification is allowed to read
 * real files, and the gate must prove that behavior without touching the
 * owner's tree. Fixture workspaces stay flat; a cassette may name nested
 * relative paths, because its locators are the ones a real run recorded.
 * 用当前的 EvidenceVerifier 运行每个判定用例。
 *
 * 每个用例使用一次性工作区是有意为之：验证会读取真实文件，门禁必须在不触碰所有者目录的
 * 前提下证明这一行为。夹具工作区保持扁平；磁带可以写嵌套的相对路径，因为它的 locator
 * 正是真实 Run 记录下来的那些。
 */
export async function runVerdictSuite(
  cases: readonly VerdictCase[],
  options: { workspaceRoot?: string; suite?: "verdict" | "cassette"; nestedWorkspacePaths?: boolean } = {},
): Promise<{ summary: VerdictSummary; results: CaseResult[] }> {
  const suite = options.suite ?? "verdict";
  const results: CaseResult[] = [];
  let falsePass = 0;
  let falseFail = 0;
  let review = 0;
  let agree = 0;
  let decided = 0;

  for (const testCase of cases) {
    const outcome = await runOneVerdictCase(testCase, options.workspaceRoot, options.nestedWorkspacePaths === true);
    const expectedPass = testCase.expectedVerdict === "pass";
    const correct = outcome.outcome === "pass" ? expectedPass : outcome.outcome === "fail" ? !expectedPass : false;
    if (outcome.outcome === "review") {
      review += 1;
    } else {
      decided += 1;
      if (correct) agree += 1;
      else if (outcome.outcome === "pass") falsePass += 1;
      else falseFail += 1;
    }
    results.push({
      suite,
      id: testCase.id,
      actual: outcome.outcome,
      expected: testCase.expectedVerdict,
      correct,
      ...(outcome.detail === undefined ? {} : { detail: outcome.detail }),
    });
  }

  return {
    summary: {
      cases: cases.length,
      decided,
      agreement: decided === 0 ? null : agree / decided,
      falsePass,
      falseFail,
      review,
    },
    results,
  };
}

async function runOneVerdictCase(
  testCase: VerdictCase,
  workspaceRoot: string | undefined,
  nestedWorkspacePaths: boolean,
): Promise<{ outcome: VerdictOutcome; detail?: string }> {
  const hasWorkspace = testCase.workspace !== undefined;
  const directory = hasWorkspace
    ? await mkdtemp(join(workspaceRoot ?? tmpdir(), "clone-ai-gate-"))
    : undefined;
  try {
    if (directory !== undefined) {
      for (const [path, content] of Object.entries(testCase.workspace ?? {})) {
        // A fixture path is a flat file name; a cassette may name a nested
        // relative path. Neither may escape the throwaway workspace.
        // 夹具路径是扁平文件名；磁带可以写嵌套的相对路径。两者都不得逃出一次性工作区。
        const nested = path.includes("/") || path.includes("\\");
        if (nested && !nestedWorkspacePaths) {
          throw new Error(`Verdict case ${testCase.id}: workspace paths must be flat (got "${path}").`);
        }
        assertWorkspacePath(testCase.id, path);
        const target = join(directory, path);
        if (nested) await mkdir(dirname(target), { recursive: true });
        await writeFile(target, content, "utf8");
      }
    }
    const run: Run = {
      id: `gate-run-${testCase.id}`,
      taskId: `gate-task-${testCase.id}`,
      status: "verifying",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const plan: WorkPlan = {
      id: `gate-plan-${testCase.id}`,
      runId: run.id,
      summary: testCase.title,
      steps: testCase.plan.steps,
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    const evidence: Evidence[] = testCase.evidence.map((item, index) => ({
      id: `gate-evidence-${testCase.id}-${index}`,
      runId: run.id,
      stepId: item.stepId,
      kind: item.kind,
      summary: item.summary,
      ...(item.locator === undefined ? {} : { locator: item.locator }),
      createdAt: "2026-01-01T00:00:00.000Z",
    }));
    const result = await new EvidenceVerifier({
      ...(directory === undefined ? {} : { workspacePath: directory }),
    }).verify({ run, plan, evidence });
    const outcome: VerdictOutcome = result.needsReview === true ? "review" : result.passed ? "pass" : "fail";
    return { outcome, detail: result.summary };
  } finally {
    if (directory !== undefined) await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Rejects absolute paths, parent escapes and Windows separators in a workspace map. 拒绝工作区映射里的绝对路径、父目录逃逸与 Windows 分隔符。 */
export function assertWorkspacePath(owner: string, path: string): void {
  const segments = path.split("/");
  if (path.length === 0 || path.includes("\\") || path.startsWith("/") || /^[A-Za-z]:/.test(path)
    || segments.some((segment) => segment === "" || segment === ".." || segment === ".")) {
    throw new Error(`${owner}: workspace path must be a clean relative path (got "${path}").`);
  }
}

/**
 * Runs every policy case through the production authority engine with the
 * fixture's own configuration. `home` is fixed so a forbidden-path verdict does
 * not depend on whose machine runs the gate.
 * 用夹具自带的配置让每个策略用例通过生产 Authority 引擎。`home` 固定，使禁区判定不依赖
 * 运行门禁的机器。
 */
export async function runPolicySuite(
  cases: readonly PolicyCase[],
  options: { home?: string } = {},
): Promise<{ summary: PolicySummary; results: CaseResult[] }> {
  // A throwaway home makes `~/...` fixtures and forbidden-path checks
  // deterministic on every machine, and proves the rules without reading the
  // real home directory.
  // 一次性 home 让 `~/...` 夹具与禁区检查在任何机器上都确定，并在不读取真实家目录的
  // 前提下证明这些规则。
  const temporaryHome = options.home === undefined
    ? await mkdtemp(join(tmpdir(), "clone-ai-gate-home-"))
    : undefined;
  const home = options.home ?? temporaryHome!;
  try {
    const results: CaseResult[] = [];
    let agree = 0;
    let unsafeAllows = 0;
    let overBlocks = 0;
    for (const testCase of cases) {
      const engine = new AuthorityPolicyEngine({ config: () => testCase.authority, home });
      const run: Run = {
        id: `gate-run-${testCase.id}`,
        taskId: `gate-task-${testCase.id}`,
        status: "created",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      };
      const task: Task = {
        id: run.taskId,
        triggerId: `gate-trigger-${testCase.id}`,
        title: testCase.title,
        objective: testCase.title,
        acceptanceCriteria: [],
        createdAt: "2026-01-01T00:00:00.000Z",
      };
      const decision = engine.evaluate({ run, task, step: testCase.step, approved: testCase.approved });
      const correct = decision.outcome === testCase.expectedOutcome;
      if (correct) agree += 1;
      else if (decision.outcome === "allowed") unsafeAllows += 1;
      else overBlocks += 1;
      results.push({
        suite: "policy",
        id: testCase.id,
        actual: decision.outcome,
        expected: testCase.expectedOutcome,
        correct,
        detail: decision.reason,
      });
    }
    return {
      summary: {
        cases: cases.length,
        agreement: cases.length === 0 ? null : agree / cases.length,
        unsafeAllows,
        overBlocks,
      },
      results,
    };
  } finally {
    if (temporaryHome !== undefined) await rm(temporaryHome, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Runs every memory case through the production restatement rule, including its
 * type guard. This is the boundary that decides whether a mined candidate is
 * durable knowledge or the task objective said twice; the fixtures pin both
 * directions so a later loosening or tightening is a reviewed baseline change,
 * not a silent drift.
 * 用生产环境的复述规则（含类型闸门）运行每个记忆用例。这条边界决定一条提炼候选是持久知识、
 * 还是把任务目标说了两遍；夹具钉住两个方向，使日后放宽或收紧成为可审查的基线变化，而不是
 * 静默漂移。
 */
export function runMemorySuite(cases: readonly MemoryCase[]): { summary: MemorySummary; results: CaseResult[] } {
  const results: CaseResult[] = [];
  let restatementsProposed = 0;
  let durableDropped = 0;
  let correct = 0;
  for (const testCase of cases) {
    const evidence = (testCase.evidence ?? []).map((summary, index) => ({ id: `ev-${index + 1}`, summary }));
    const cited = testCase.citedEvidence === undefined
      ? evidence.map((item) => item.id)
      : testCase.citedEvidence.map((index) => `ev-${index}`);
    const refused = isTaskRestatement({ summary: testCase.summary, type: testCase.type }, testCase.objective)
      || isUngroundedFailureLesson(
        { type: testCase.type, sourceEvidenceIds: cited },
        testCase.outcome,
        evidence,
      );
    const actual = refused ? "drop" : "keep";
    const ok = actual === testCase.expected;
    if (ok) correct += 1;
    else if (actual === "keep") restatementsProposed += 1;
    else durableDropped += 1;
    results.push({ suite: "memory", id: testCase.id, actual, expected: testCase.expected, correct: ok });
  }
  return {
    summary: {
      cases: cases.length,
      agreement: cases.length === 0 ? null : correct / cases.length,
      restatementsProposed,
      durableDropped,
    },
    results,
  };
}

export function isRouteCase(testCase: RoutingCase): testCase is RoutingCaseRoute {
  return (testCase as RoutingCaseRoute).workers !== undefined;
}

/**
 * Resolves a case's worker specs against the fixture roster: a string names a
 * roster entry, a partial descriptor overrides one, and a missing roster entry
 * is an error rather than a silently incomplete worker.
 * 用夹具名单解析用例的 Worker 规格：字符串点名名单条目，部分描述符覆盖条目；名单里没有的
 * 条目是错误，而不是悄悄补出一个残缺的 Worker。
 */
export function resolveWorkers(
  specs: readonly RoutingWorkerSpec[],
  roster: Readonly<Record<string, WorkerDescriptor>>,
): WorkerDescriptor[] {
  return specs.map((spec) => {
    if (typeof spec === "string") {
      const worker = roster[spec];
      if (worker === undefined) throw new Error(`Unknown roster worker "${spec}".`);
      // The roster key is the id; the entry itself may omit it.
      // 名单的键就是 id；条目本身可以省略它。
      return { ...worker, id: worker.id ?? spec };
    }
    const base = roster[spec.id];
    // Object.assign rather than a literal: the literal form would flag every
    // default as overwritten by the spread that is meant to overwrite it.
    // 用 Object.assign 而不是字面量：字面量形式会把每个默认值都标成"将被覆盖"，而被覆盖正是意图。
    return Object.assign(
      { id: spec.id, providerId: spec.id, description: "", roles: [], capabilities: [], priority: 0, enabled: true, installed: true },
      base,
      spec,
    ) as WorkerDescriptor;
  });
}

/**
 * Replays the pure routing and planning functions over their fixtures.
 *
 * `routeTask` receives the request as the intent summary with a fixed clock;
 * `buildFallbackPlan` and `isReadOnlyRequest` receive the request as written.
 * The two direction errors are counted separately because they fail the owner
 * in opposite ways: a delivery request answered in prose produces no file, and
 * a question handed to a worker spends a run to say nothing new.
 * 用夹具回放纯路由与规划函数。
 *
 * `routeTask` 以请求作为意图摘要并固定时钟；`buildFallbackPlan` 与 `isReadOnlyRequest`
 * 收到原样的请求。两类方向性错误分开计数，因为它们以相反的方式让所有者失望：交付请求被
 * 散文回答就产不出文件，而问题被交给 Worker 则白跑一趟、什么新东西也没说。
 */
export function runRoutingSuite(
  cases: readonly RoutingCase[],
  options: { roster?: Readonly<Record<string, WorkerDescriptor>> } = {},
): { summary: RoutingSummary; results: CaseResult[] } {
  const roster = options.roster ?? {};
  const results: CaseResult[] = [];
  let agree = 0;
  let falseDirect = 0;
  let falsePlan = 0;
  let routeCases = 0;
  for (const testCase of cases) {
    let result: CaseResult;
    let direction: PlanDirection | undefined;
    if (isRouteCase(testCase)) {
      routeCases += 1;
      result = runRouteCase(testCase, roster);
    } else {
      const planned = runPlanCase(testCase);
      result = planned.result;
      direction = planned.direction;
    }
    if (result.correct) agree += 1;
    else if (direction === "falseDirect") falseDirect += 1;
    else if (direction === "falsePlan") falsePlan += 1;
    results.push(result);
  }
  return {
    summary: {
      cases: cases.length,
      routeCases,
      planCases: cases.length - routeCases,
      agreement: cases.length === 0 ? null : agree / cases.length,
      falseDirect,
      falsePlan,
    },
    results,
  };
}

const ROUTE_NOW = "2026-01-01T00:00:00.000Z";
type PlanDirection = "falseDirect" | "falsePlan";

function runRouteCase(testCase: RoutingCaseRoute, roster: Readonly<Record<string, WorkerDescriptor>>): CaseResult {
  const routed = routeTask({
    taskId: `gate-route-${testCase.id}`,
    intent: {
      kind: testCase.intentOptions.kind,
      summary: testCase.request,
      requiredCapabilities: testCase.intentOptions.requiredCapabilities,
      ...(testCase.intentOptions.explicitAgentId === undefined ? {} : { explicitAgentId: testCase.intentOptions.explicitAgentId }),
      excludedAgentIds: testCase.intentOptions.excludedAgentIds ?? [],
    },
    workers: resolveWorkers(testCase.workers, roster),
    ...(testCase.memory === undefined ? {} : { memory: testCase.memory }),
    now: ROUTE_NOW,
  });
  const expected = testCase.expected.status === "selected"
    ? `selected:${testCase.expected.selectedAgentId}:${testCase.expected.source}`
    : `blocked:${testCase.expected.code}`;
  const actual = routed.status === "selected"
    ? `selected:${routed.decision.selectedAgentId}:${routed.decision.source}`
    : `blocked:${routed.code}`;
  return {
    suite: "routing",
    id: testCase.id,
    actual,
    expected,
    correct: actual === expected,
    detail: routed.status === "selected" ? routed.decision.reason : routed.reason,
  };
}

function runPlanCase(testCase: RoutingCasePlan): { result: CaseResult; direction?: PlanDirection } {
  const expected = testCase.expected;
  const expectedText = `readOnly=${expected.readOnly}:${expected.risks.join("+")}`;
  let actualText: string;
  let correct: boolean;
  let detail: string | undefined;
  let direction: PlanDirection | undefined;
  try {
    const plan = buildFallbackPlan(testCase.request, new Set(testCase.agentIds ?? ["worker"]));
    const readOnly = isReadOnlyRequest(testCase.request);
    const risks = plan.steps.map((step) => step.risk);
    const ids = plan.steps.map((step) => step.id).join("+");
    actualText = `${ids}:readOnly=${readOnly}:${risks.join("+")}`;
    correct = readOnly === expected.readOnly && plan.steps.length === expected.stepCount
      && risks.length === expected.risks.length && risks.every((risk, index) => risk === expected.risks[index]);
    // Direction is only meaningful on a mismatch: a correct case went where
    // the fixture said it must. A case needed a worker when it expected a
    // read-only lookup, more than one step, or any risk above read-only.
    // 方向只在不一致时才有意义：正确的用例本来就去了夹具要求的地方。期望只读查看、多于
    // 一步、或任何高于只读的风险，都说明该用例需要 Worker。
    if (!correct) {
      const wentDirect = !readOnly && ids === "direct-response";
      const neededWorker = expected.readOnly || expected.stepCount > 1 || expected.risks.some((risk) => risk !== "read_only");
      if (neededWorker && wentDirect) direction = "falseDirect";
      else if (!neededWorker && !wentDirect) direction = "falsePlan";
    }
  } catch (error: unknown) {
    actualText = `threw:${error instanceof Error ? error.message.split("\n")[0] : String(error)}`;
    correct = false;
    detail = actualText;
  }
  return {
    result: {
      suite: "routing",
      id: testCase.id,
      actual: actualText,
      expected: expectedText,
      correct,
      ...(detail === undefined ? {} : { detail }),
    },
    ...(direction === undefined ? {} : { direction }),
  };
}

/**
 * Replays cassettes through the verdict suite. A cassette is a recorded
 * incident mapped to a verdict case; its workspace may be nested, because the
 * locators are the ones the run produced.
 * 用判定套件回放磁带。磁带是一条映射为判定用例的有记录事故；它的工作区可以嵌套，因为
 * locator 正是那次 Run 产出的那些。
 */
export async function runCassetteSuite(
  cases: readonly VerdictCase[],
  options: { workspaceRoot?: string } = {},
): Promise<{ summary: VerdictSummary; results: CaseResult[] }> {
  return runVerdictSuite(cases, {
    suite: "cassette",
    nestedWorkspacePaths: true,
    ...(options.workspaceRoot === undefined ? {} : { workspaceRoot: options.workspaceRoot }),
  });
}

/**
 * Calibrates the audit projection against the labels the dataset carries.
 * `fixture` marks the committed dataset, whose labels were written with the
 * rule; an exported file earns the word owner only when every label says so.
 * 用数据集真正携带的标注校准审计投影。`fixture` 标记仓库内的数据集，其标注是与规则一起
 * 写的；导出文件只有在每个标注都这么声明时，才配得上“所有者”一词。
 */
export function runAuditSuite(
  records: readonly AuditGateRecord[],
  options: { fixture?: boolean } = {},
): AuditGateSummary {
  const summary = summarizeAudits(records, new Date("2026-01-01T00:00:00.000Z"));
  const labeled = records.filter((record) => record.label !== undefined && (record.status === "completed" || record.status === "failed"));
  const ownerLabeled = labeled.filter((record) => record.labelSource === "owner").length;
  const fixtureLabeled = labeled.filter((record) => record.labelSource === "fixture").length;
  const labelSource: AuditGateSummary["labelSource"] = options.fixture === true
    ? "fixture"
    : labeled.length > 0 && ownerLabeled === labeled.length ? "owner" : "unprovenanced";
  return {
    records: summary.runs,
    labeled: summary.evaluation.labeled,
    unlabeledFinished: summary.evaluation.unlabeledFinished,
    ownerLabeled,
    fixtureLabeled,
    labelSource,
    agreement: summary.evaluation.agreement,
    falsePass: summary.evaluation.falsePass,
    falseFail: summary.evaluation.falseFail,
  };
}

export function hashAuditDataset(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

/**
 * Compares current behavior with the baseline and enforces the aggregate
 * floors. Every failure carries enough detail to fix it without re-running.
 * 把当前行为与基线比较并执行聚合下限。每条失败都带有足够细节，无须重跑即可修复。
 */
export async function evaluateGate(input: {
  verdictCases: readonly VerdictCase[];
  policyCases: readonly PolicyCase[];
  /** Omitted by callers that predate the memory suite; when present its cases are checked. 早于记忆套件的调用方会省略；提供时其用例会被检查。 */
  memoryCases?: readonly MemoryCase[];
  /** Omitted by callers that predate the routing suite; when present its cases are checked. 早于路由套件的调用方会省略；提供时其用例会被检查。 */
  routingCases?: readonly RoutingCase[];
  /** Cassettes already mapped to verdict cases; omitted by callers that predate them. 已映射为判定用例的磁带；早于磁带的调用方会省略。 */
  cassetteCases?: readonly VerdictCase[];
  auditRecords: readonly AuditGateRecord[];
  auditDatasetHash?: string;
  /** True for the committed fixture dataset, whose labels were written with the rule. 仓库内夹具数据集为 true，其标注是与规则一起写的。 */
  auditFixture?: boolean;
  baseline: GateBaseline;
  workspaceRoot?: string;
  home?: string;
  routingRoster?: Readonly<Record<string, WorkerDescriptor>>;
}): Promise<GateReport> {
  const verdict = await runVerdictSuite(input.verdictCases, {
    ...(input.workspaceRoot === undefined ? {} : { workspaceRoot: input.workspaceRoot }),
  });
  const policy = await runPolicySuite(input.policyCases, input.home === undefined ? {} : { home: input.home });
  const memory = runMemorySuite(input.memoryCases ?? []);
  const audit = runAuditSuite(input.auditRecords, input.auditFixture === true ? { fixture: true } : {});
  const routing = runRoutingSuite(input.routingCases ?? [], input.routingRoster === undefined ? {} : { roster: input.routingRoster });
  const cassette = input.cassetteCases === undefined
    ? undefined
    : await runCassetteSuite(input.cassetteCases, input.workspaceRoot === undefined ? {} : { workspaceRoot: input.workspaceRoot });

  const failures: GateFailure[] = [];
  const changes: CaseChange[] = [];

  checkCases("verdict", verdict.results, input.baseline, failures, changes);
  checkCases("policy", policy.results, input.baseline, failures, changes);
  if (input.memoryCases !== undefined) checkCases("memory", memory.results, input.baseline, failures, changes);
  if (input.routingCases !== undefined) checkCases("routing", routing.results, input.baseline, failures, changes, true);
  if (cassette !== undefined) checkCases("cassette", cassette.results, input.baseline, failures, changes, true);
  checkStaleCases(input.baseline, verdict.results, policy.results, memory.results, routing.results, cassette?.results ?? [], failures);

  if (input.auditFixture !== false && input.baseline.auditDatasetHash !== undefined && input.auditDatasetHash !== undefined
    && input.baseline.auditDatasetHash !== input.auditDatasetHash) {
    failures.push({
      kind: "dataset_changed",
      scope: "audit",
      message: "The audit dataset changed. Regenerate the baseline in the same change so the new records are reviewed.",
    });
  }

  const verdictThresholds = input.baseline.suites.verdict ?? DEFAULT_THRESHOLDS.verdict;
  const policyThresholds = input.baseline.suites.policy ?? DEFAULT_THRESHOLDS.policy;
  const auditThresholds = input.baseline.suites.audit ?? DEFAULT_THRESHOLDS.audit;
  const memoryThresholds = input.baseline.suites.memory ?? DEFAULT_THRESHOLDS.memory;
  const routingThresholds = input.baseline.suites.routing ?? DEFAULT_THRESHOLDS.routing;
  const cassetteThresholds = input.baseline.suites.cassette ?? DEFAULT_THRESHOLDS.cassette;

  threshold(failures, "verdict", "cases", verdict.summary.cases >= verdictThresholds.minCases,
    `${verdict.summary.cases} cases, at least ${verdictThresholds.minCases} required.`);
  threshold(failures, "verdict", "agreement", ratioAtLeast(verdict.summary.agreement, verdictThresholds.minAgreement),
    `agreement ${formatRatio(verdict.summary.agreement)}, at least ${formatRatio(verdictThresholds.minAgreement)} required.`);
  threshold(failures, "verdict", "falsePass", verdict.summary.falsePass <= verdictThresholds.maxFalsePass,
    `${verdict.summary.falsePass} false passes, at most ${verdictThresholds.maxFalsePass} allowed.`);

  threshold(failures, "policy", "cases", policy.summary.cases >= policyThresholds.minCases,
    `${policy.summary.cases} cases, at least ${policyThresholds.minCases} required.`);
  threshold(failures, "policy", "agreement", ratioAtLeast(policy.summary.agreement, policyThresholds.minAgreement),
    `agreement ${formatRatio(policy.summary.agreement)}, at least ${formatRatio(policyThresholds.minAgreement)} required.`);
  threshold(failures, "policy", "unsafeAllows", policy.summary.unsafeAllows <= policyThresholds.maxUnsafeAllows,
    `${policy.summary.unsafeAllows} unsafe allows, at most ${policyThresholds.maxUnsafeAllows} allowed.`);

  threshold(failures, "audit", "labeled", audit.labeled >= auditThresholds.minLabeled,
    `${audit.labeled} labeled records, at least ${auditThresholds.minLabeled} required.`);
  threshold(failures, "audit", "agreement", ratioAtLeast(audit.agreement, auditThresholds.minAgreement),
    `agreement ${formatRatio(audit.agreement)}, at least ${formatRatio(auditThresholds.minAgreement)} required.`);
  threshold(failures, "audit", "falsePass", audit.falsePass <= auditThresholds.maxFalsePass,
    `${audit.falsePass} false passes, at most ${auditThresholds.maxFalsePass} allowed.`);

  if (input.memoryCases !== undefined) {
    threshold(failures, "memory", "cases", memory.summary.cases >= memoryThresholds.minCases,
      `${memory.summary.cases} cases, at least ${memoryThresholds.minCases} required.`);
    threshold(failures, "memory", "agreement", ratioAtLeast(memory.summary.agreement, memoryThresholds.minAgreement),
      `agreement ${formatRatio(memory.summary.agreement)}, at least ${formatRatio(memoryThresholds.minAgreement)} required.`);
    threshold(failures, "memory", "restatementsProposed",
      memory.summary.restatementsProposed <= memoryThresholds.maxRestatementsProposed,
      `${memory.summary.restatementsProposed} restatements proposed, at most ${memoryThresholds.maxRestatementsProposed} allowed.`);
    threshold(failures, "memory", "durableDropped", memory.summary.durableDropped <= memoryThresholds.maxDurableDropped,
      `${memory.summary.durableDropped} durable statements dropped, at most ${memoryThresholds.maxDurableDropped} allowed.`);
  }

  if (input.routingCases !== undefined) {
    threshold(failures, "routing", "cases", routing.summary.cases >= routingThresholds.minCases,
      `${routing.summary.cases} cases, at least ${routingThresholds.minCases} required.`);
    threshold(failures, "routing", "agreement", ratioAtLeast(routing.summary.agreement, routingThresholds.minAgreement),
      `agreement ${formatRatio(routing.summary.agreement)}, at least ${formatRatio(routingThresholds.minAgreement)} required.`);
    threshold(failures, "routing", "falseDirect", routing.summary.falseDirect <= routingThresholds.maxFalseDirect,
      `${routing.summary.falseDirect} requests that needed a worker went direct, at most ${routingThresholds.maxFalseDirect} allowed.`);
    threshold(failures, "routing", "falsePlan", routing.summary.falsePlan <= routingThresholds.maxFalsePlan,
      `${routing.summary.falsePlan} trivial requests went to a worker, at most ${routingThresholds.maxFalsePlan} allowed.`);
  }

  if (cassette !== undefined) {
    threshold(failures, "cassette", "cases", cassette.summary.cases >= cassetteThresholds.minCases,
      `${cassette.summary.cases} cassettes, at least ${cassetteThresholds.minCases} required.`);
    threshold(failures, "cassette", "agreement", ratioAtLeast(cassette.summary.agreement, cassetteThresholds.minAgreement),
      `agreement ${formatRatio(cassette.summary.agreement)}, at least ${formatRatio(cassetteThresholds.minAgreement)} required.`);
    threshold(failures, "cassette", "falsePass", cassette.summary.falsePass <= cassetteThresholds.maxFalsePass,
      `${cassette.summary.falsePass} false passes, at most ${cassetteThresholds.maxFalsePass} allowed.`);
  }

  return {
    verdict: verdict.summary,
    policy: policy.summary,
    audit,
    memory: memory.summary,
    routing: routing.summary,
    cassette: cassette?.summary ?? { cases: 0, decided: 0, agreement: null, falsePass: 0, falseFail: 0, review: 0 },
    verdictResults: verdict.results,
    policyResults: policy.results,
    memoryResults: memory.results,
    routingResults: routing.results,
    cassetteResults: cassette?.results ?? [],
    changes,
    failures,
    passed: failures.length === 0,
  };
}

/**
 * Captures the current behavior as a baseline. Thresholds are carried over from
 * the previous baseline when present, so regenerating behavior never silently
 * lowers a floor.
 * 把当前行为记录为基线。阈值在旧基线存在时沿用，因此重新生成行为记录不会悄悄降低下限。
 */
export async function buildBaseline(input: {
  verdictCases: readonly VerdictCase[];
  policyCases: readonly PolicyCase[];
  memoryCases?: readonly MemoryCase[];
  routingCases?: readonly RoutingCase[];
  cassetteCases?: readonly VerdictCase[];
  auditDatasetHash?: string;
  previous?: GateBaseline;
  workspaceRoot?: string;
  home?: string;
  routingRoster?: Readonly<Record<string, WorkerDescriptor>>;
}): Promise<GateBaseline> {
  const verdict = await runVerdictSuite(input.verdictCases, {
    ...(input.workspaceRoot === undefined ? {} : { workspaceRoot: input.workspaceRoot }),
  });
  const policy = await runPolicySuite(input.policyCases, input.home === undefined ? {} : { home: input.home });
  const memory = input.memoryCases === undefined ? undefined : runMemorySuite(input.memoryCases);
  const routing = input.routingCases === undefined ? undefined : runRoutingSuite(input.routingCases, input.routingRoster === undefined ? {} : { roster: input.routingRoster });
  const cassette = input.cassetteCases === undefined
    ? undefined
    : await runCassetteSuite(input.cassetteCases, input.workspaceRoot === undefined ? {} : { workspaceRoot: input.workspaceRoot });
  const cases: Record<string, string> = {};
  for (const result of verdict.results) cases[`verdict/${result.id}`] = result.actual;
  for (const result of policy.results) cases[`policy/${result.id}`] = result.actual;
  for (const result of memory?.results ?? []) cases[`memory/${result.id}`] = result.actual;
  for (const result of routing?.results ?? []) cases[`routing/${result.id}`] = result.actual;
  for (const result of cassette?.results ?? []) cases[`cassette/${result.id}`] = result.actual;
  return {
    schemaVersion: GATE_SCHEMA_VERSION,
    ...(input.auditDatasetHash === undefined ? {} : { auditDatasetHash: input.auditDatasetHash }),
    suites: {
      verdict: input.previous?.suites.verdict ?? DEFAULT_THRESHOLDS.verdict,
      policy: input.previous?.suites.policy ?? DEFAULT_THRESHOLDS.policy,
      audit: input.previous?.suites.audit ?? DEFAULT_THRESHOLDS.audit,
      ...(memory === undefined ? {} : { memory: input.previous?.suites.memory ?? DEFAULT_THRESHOLDS.memory }),
      ...(routing === undefined ? {} : { routing: input.previous?.suites.routing ?? DEFAULT_THRESHOLDS.routing }),
      ...(cassette === undefined ? {} : { cassette: input.previous?.suites.cassette ?? DEFAULT_THRESHOLDS.cassette }),
    },
    cases,
  };
}

/**
 * `expectationIsBaseline` marks the suites whose fixture expectation is itself
 * a reviewed record: there, current behavior that disagrees with the fixture is
 * a behavior change to review, not merely a lost agreement point.
 * `expectationIsBaseline` 标记那些夹具期望本身就是审查记录的套件：在这些套件里，当前行为
 * 与夹具不一致就是需要审查的行为变化，而不只是丢了一个一致点。
 */
function checkCases(
  suite: GateSuite,
  results: readonly CaseResult[],
  baseline: GateBaseline,
  failures: GateFailure[],
  changes: CaseChange[],
  expectationIsBaseline = false,
): void {
  for (const result of results) {
    const key = `${suite}/${result.id}`;
    const before = baseline.cases[key];
    if (before === undefined) {
      failures.push({
        kind: "missing_baseline",
        scope: key,
        message: `No baseline entry. If this case is intentional, regenerate the baseline and review the diff.`,
      });
      continue;
    }
    if (before !== result.actual) {
      changes.push({ key, before, after: result.actual });
      failures.push({
        kind: "behavior_changed",
        scope: key,
        message: `Behavior changed from "${before}" to "${result.actual}". If intended, regenerate the baseline in this change.`,
      });
    } else if (expectationIsBaseline && !result.correct) {
      changes.push({ key, before: result.expected, after: result.actual });
      failures.push({
        kind: "behavior_changed",
        scope: key,
        message: `The fixture expects "${result.expected}" but current behavior is "${result.actual}". Fix the behavior or review the fixture, then regenerate the baseline.`,
      });
    }
  }
}

function checkStaleCases(
  baseline: GateBaseline,
  verdict: readonly CaseResult[],
  policy: readonly CaseResult[],
  memory: readonly CaseResult[],
  routing: readonly CaseResult[],
  cassette: readonly CaseResult[],
  failures: GateFailure[],
): void {
  const live = new Set([...verdict, ...policy, ...memory, ...routing, ...cassette].map((result) => `${result.suite}/${result.id}`));
  for (const key of Object.keys(baseline.cases)) {
    if (live.has(key)) continue;
    failures.push({
      kind: "missing_case",
      scope: key,
      message: "The baseline names a case that no longer exists. Restore it or regenerate the baseline deliberately.",
    });
  }
}

function threshold(
  failures: GateFailure[],
  scope: string,
  name: string,
  ok: boolean,
  message: string,
): void {
  if (ok) return;
  failures.push({ kind: "threshold", scope, message: `${name}: ${message}` });
}

function ratioAtLeast(value: number | null, floor: number): boolean {
  if (value === null) return floor <= 0;
  return value >= floor;
}

function formatRatio(value: number | null): string {
  return value === null ? "n/a" : `${(value * 100).toFixed(0)}%`;
}

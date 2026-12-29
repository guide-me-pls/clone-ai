import { createHash, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import type {
  AgentRegistry,
  ApprovalGrant,
  ArtifactContract,
  Evidence,
  ExecutionAssignment,
  JournalEvent,
  ExecutionEvent,
  MemoryContextPacket,
  PlanStep,
  PolicyEngine,
  RiskClass,
  Run,
  RunStatus,
  RuntimeAdapter,
  RuntimeCapabilities,
  ModelUsage,
  OwnerDecisionNotice,
  OwnerDecisionNotifier,
  PolicyDecision,
  PolicyJudge,
  SubagentRun,
  SubagentVerificationResult,
  SubagentWorkOrder,
  Task,
  Trigger,
  VerificationResult,
  Verifier,
  WorkPlan,
  WorkerMemorySource,
} from "./contracts.ts";
import type { ArtifactJudgeInput, ArtifactJudgeResult } from "./artifact-judge.ts";
import type { JournalStore } from "./journal.ts";
import { approvalKey, assertTransition, emptyProjection, reduceEvent, subagentKey, type RuntimeProjection } from "./run-state.ts";
import { CapacityGate, type CapacitySnapshot } from "./capacity.ts";
import { MemoryPipeline } from "../memory/memory-pipeline.ts";
import { CapabilityDispatcher } from "../workers/capability-dispatcher.ts";
import { BUILT_IN_CATALOG, corroborateFailures, failureSignature, type FailureCategory, type FailureReport, type OutcomeCatalog } from "./failure-analysis.ts";
import {
  artifactChanges,
  diffWorkspace,
  JsonWorkspaceCheckpointStore,
  snapshotWorkspace,
  type WorkspaceChange,
  type WorkspaceCheckpointStore,
} from "./workspace-evidence.ts";
import { writeScopeLock, writeScopeLockFile } from "./write-scope-lock.ts";
import {
  applyIsolatedArtifacts,
  looksLikeRelativeFile,
  prepareIsolatedWorkspace,
  requiresIsolatedWorkspace,
  type IsolatedWorkspace,
} from "./isolated-workspace.ts";
import { extractFileExpectations } from "./verification.ts";
import { approvedCheckName, type VerifyNamedCheck } from "./verifier-plugins.ts";
import { CLONE_DIRECTORY_NAME } from "../config/clone-home.ts";
import { canonicalPath, isForbiddenPath, parseScope, pathWithin, scopeCovers, type Scope } from "../authority/scope.ts";
import { ensureWriteScopes } from "../authority/write-scopes.ts";
import { WORKER_BRIEF_MAX_CHARS } from "../planning/worker-brief.ts";
import { appendWorkspaceHandoff, readWorkspaceHandoff } from "./workspace-handoff.ts";
import {
  validateConnectorActionArguments,
  type ConnectorActionDescriptor,
  type ConnectorActionPort,
  type ConnectorActionRegistry,
  type ConnectorActionReceipt,
} from "../connectors/action-connector.ts";
import { sanitizeObserved } from "../connectors/connector.ts";

const ORPHANED_PLANNING_THRESHOLD_MS = 15 * 60 * 1000;

// Runs this process is executing right now, across every runtime instance.
// A lease can lapse while the machine sleeps; a run that is still being
// executed here is not orphaned, and recovery must not steal it.
// 本进程此刻正在执行的 Run，跨所有 runtime 实例。机器休眠时租约可能失效；仍在这里执行的
// Run 不是孤儿，恢复不得抢占它。
const activeRunExecutions = new Map<string, number>();

/** True while this process is executing the run. 本进程正在执行该 Run 时为 true。 */
export function isRunExecutingInProcess(runId: string): boolean {
  return (activeRunExecutions.get(runId) ?? 0) > 0;
}

function isOrphanedPlanningCandidate(run: Run, now: number): boolean {
  return run.status === "planning" && run.planId === undefined
    && Date.parse(run.updatedAt) < now - ORPHANED_PLANNING_THRESHOLD_MS;
}

export interface CloneRuntimeOptions {
  journal: JournalStore;
  policy: PolicyEngine;
  verifier: Verifier;
  /**
   * Configured governed action connectors. Absent means no worker receives a
   * connector-action port and external tools remain refused by default.
   * 已配置的受治理动作连接器。缺省表示没有 Worker 会收到连接器动作端口，外部工具
   * 继续按默认规则拒绝。
   */
  actionConnectors?: ConnectorActionRegistry;
  /** Runs the same policy-checked catalog command for the Worker and verifier. Worker 和验收器共用的命令入口。 */
  checkNamed?: VerifyNamedCheck;
  memory: MemoryPipeline;
  /**
   * Optional recall port. When present, the Kernel compiles a scoped memory
   * packet for each assignment so any worker — Pi, a coding CLI, or a future
   * provider — receives the same owner-governed context without the memory
   * ever living inside the tool.
   * 可选的召回端口。存在时，Kernel 会为每次派发编译有作用域的记忆包，使任何 Worker
   * （Pi、Coding CLI 或未来的 Provider）都收到同一份由所有者治理的上下文，而记忆
   * 从不驻留在工具内部。
   */
  memorySource?: WorkerMemorySource;
  /** Owner-editable failure taxonomy used for diagnostics. 所有者可编辑的失败分类目录。 */
  failureCatalog?: OutcomeCatalog;
  /**
   * Owner-facing notification when a run stops for an approval or a review.
   * The Kernel calls it once per run/step/kind; a throwing notifier is ignored.
   * 当 Run 因审批或复核停下时面向所有者的通知。Kernel 每个 Run/步骤/类型只调用一次；
   * 抛错的通知器被忽略。
   */
  ownerDecisionNotifier?: OwnerDecisionNotifier;
  /**
   * Appeal port for a step the policy engine denied. Absent means the owner
   * decides; a thrown error or an unparsable answer also becomes `ask`.
   * 被 Policy 引擎拒绝的步骤的上诉端口。缺失表示由所有者决定；抛错或无法解析的回答也变成
   * `ask`。
   */
  policyJudge?: PolicyJudge;
  /** Workspace supervised by this Runtime. 工作本次 Runtime 监督的 Workspace。 */
  workspacePath?: string;
  /**
   * Exact execution-lock database. Omitted, the lock lives under
   * `<workspace>/.clone`; the assembly passes the clone home's runtime lock so
   * a machine-root workspace never becomes a write location.
   * 精确的执行锁数据库。省略时锁在 `<workspace>/.clone` 下；组装会传入 clone home 的
   * 运行时锁，使机器根目录永远不会成为写入位置。
   */
  workspaceLockFile?: string;
  /**
   * The workspace is a sandbox this Runtime owns (a repair worktree), so it is
   * writable without a plan scope. Must never be set for the owner's live tree.
   * 工作区是本 Runtime 拥有的沙箱（修复 worktree），因此无需计划 Scope 即可写。绝不用于
   * 所有者的活树。
   */
  workspaceWritable?: boolean;
  /** Optional durable checkpoint store; a JSON store is created when omitted. 可选的持久检查点 Store。 */
  workspaceCheckpointStore?: WorkspaceCheckpointStore;
  /** Optional directory used by the default checkpoint store. 默认检查点目录。 */
  workspaceCheckpointDirectory?: string;
  /**
   * Where external/irreversible steps get an isolated tree. Defaults to a temp
   * directory so a missing option never sandboxes inside the owner's project.
   * 外部/不可逆步骤获得隔离树的位置。默认用临时目录，避免漏传选项时沙箱落在所有者项目里。
   */
  isolatedWorkspaceRoot?: string;
  /**
   * Directory that holds per-workspace handoff ledgers. Omitted disables
   * ledger reads and writes, which keeps direct Runtime unit tests free of
   * side effects on the filesystem.
   * 存放每工作区交接账本的目录。省略时禁用账本读写，使直接构造 Runtime 的单元测试
   * 不产生文件系统副作用。
   */
  handoffDirectory?: string;
  /**
   * The executor ids the Kernel will accept in a plan, resolved at proposal
   * time.
   *
   * Without it a plan naming a worker that does not exist is journaled as
   * `queued` and only fails once a consumer tries to dispatch it: the owner
   * sees an accepted run that can never run. Validating the name at the gate
   * turns a silent future failure into an immediate, fixable rejection.
   *
   * 由 Kernel 在提案时解析、可被计划接受的执行者 id。
   *
   * 没有它时，写了不存在 Worker 的计划会以 `queued` 记入 Journal，直到消费者尝试派发
   * 才失败：所有者看到的是一个永远跑不起来的已接受 Run。在入口校验名称，把一次沉默的
   * 未来失败变成即时且可修复的拒绝。
   */
  knownAgentIds?: () => Set<string>;
  /**
   * Shared concurrency gate for worker executions. One gate per process, so the
   * queue and every subagent wave draw from the same machine budget. Omitted
   * means an unlimited gate (tests that do not care about capacity).
   * Worker 执行的共享并发闸门。每进程一个，使队列与每个子 Agent 波次从同一份机器预算里
   * 取用。省略表示不限制（不关心容量的测试）。
   */
  capacityGate?: CapacityGate;
  /**
   * Optional model judge for a work order whose evidence does not literally
   * satisfy its artifact contract. When absent or unsure, the run stops for
   * the owner's review instead of failing.
   * 可选：证据未字面满足产物合同时的模型裁判。缺省或无法确定时，Run 停下来等待所有者
   * 复核，而不是失败。
   */
  artifactJudge?: (input: ArtifactJudgeInput) => Promise<ArtifactJudgeResult>;
}

export interface DispatchResult {
  run: Run;
  status: RunStatus;
  verification?: VerificationResult;
}

export interface ExecutionGuard {
  ownerId?: string;
  signal?: AbortSignal;
}

/**
 * The Runtime is the supervisor. It owns state transitions, authority,
 * evidence, verification, and memory requests. An agent only receives a
 * bounded execution assignment or child work order; it cannot close a Run.
 *
 * Runtime 负责状态流转、授权、证据、验证与记忆请求。Agent 只能收到受边界
 * 约束的执行 Assignment 或子 WorkOrder，绝不能自行关闭 Run。
 */
/** Carries a black-box worker's structured failure report up to the retry loop. 把黑盒 Worker 的结构化失败报告带到重试循环。 */
/**
 * A step stopped because it spent its declared budget. Separate from
 * WorkerFailure because nothing misbehaved: the Kernel asked it to stop.
 * 某步骤因用尽声明预算而停止。与 WorkerFailure 分开，因为并没有东西行为失常：是 Kernel 让它停的。
 */
export class BudgetExceeded extends Error {
  readonly signature: string;
  constructor(message: string, signature: string) {
    super(message);
    this.name = "BudgetExceeded";
    this.signature = signature;
  }
}

export class WorkerFailure extends Error {
  readonly report?: FailureReport;

  constructor(message: string, report?: FailureReport) {
    super(message);
    this.name = "WorkerFailure";
    if (report !== undefined) this.report = report;
  }
}

/**
 * A subagent produced an answer but not every promised artifact, and the judge
 * could not settle it. The run stops as `waiting_review`; the owner accepts the
 * evidence or rejects the result. It is not a worker failure.
 * 子 Agent 给出了回答，但缺少承诺的产物，且裁判无法裁决。Run 以 `waiting_review` 停下；
 * 所有者接受证据或拒绝结果。这不是 Worker 失败。
 */
export class SubagentReviewRequired extends Error {
  readonly verification: SubagentVerificationResult;

  constructor(verification: SubagentVerificationResult) {
    super(verification.summary);
    this.name = "SubagentReviewRequired";
    this.verification = verification;
  }
}

export class CloneRuntime {
  readonly #journal: JournalStore;
  readonly #policy: PolicyEngine;
  readonly #verifier: Verifier;
  readonly #actionConnectors?: ConnectorActionRegistry;
  readonly #memory: MemoryPipeline;
  /** Highest journal sequence already folded into the projection. 已并入投影的最高 Journal 序号。 */
  #appliedSequence = 0;
  readonly #memorySource?: WorkerMemorySource;
  readonly #failureCatalog: OutcomeCatalog;
  readonly #workspacePath?: string;
  readonly #workspaceLockFile?: string;
  readonly #workspaceWritable: boolean;
  readonly #capacityGate: CapacityGate;
  readonly #workspaceCheckpoints?: WorkspaceCheckpointStore;
  readonly #isolatedWorkspaceRoot: string;
  readonly #handoffDirectory?: string;
  readonly #knownAgentIds?: () => Set<string>;
  readonly #artifactJudge?: (input: ArtifactJudgeInput) => Promise<ArtifactJudgeResult>;
  readonly #ownerDecisionNotifier?: OwnerDecisionNotifier;
  readonly #policyJudge?: PolicyJudge;
  readonly #checkNamed?: VerifyNamedCheck;
  /** One notice per run/step/kind, so re-entering waiting_approval does not repeat it. 每个 Run/步骤/类型一条，重复进入等待不会重复通知。 */
  readonly #decisionNotices = new Set<string>();
  #state: RuntimeProjection = emptyProjection();
  #hydrated = false;
  readonly #executionGuards = new Map<string, ExecutionGuard>();
  readonly #cancellationControllers = new Map<string, AbortController>();

  constructor(options: CloneRuntimeOptions) {
    this.#journal = options.journal;
    this.#policy = options.policy;
    this.#verifier = options.verifier;
    this.#actionConnectors = options.actionConnectors;
    this.#memory = options.memory;
    this.#memorySource = options.memorySource;
    this.#failureCatalog = options.failureCatalog ?? BUILT_IN_CATALOG;
    this.#knownAgentIds = options.knownAgentIds;
    this.#artifactJudge = options.artifactJudge;
    this.#ownerDecisionNotifier = options.ownerDecisionNotifier;
    this.#policyJudge = options.policyJudge;
    this.#checkNamed = options.checkNamed;
    this.#capacityGate = options.capacityGate ?? new CapacityGate();
    this.#workspacePath = options.workspacePath === undefined ? undefined : resolve(options.workspacePath);
    this.#workspaceLockFile = options.workspaceLockFile === undefined ? undefined : resolve(options.workspaceLockFile);
    this.#workspaceWritable = options.workspaceWritable === true && this.#workspacePath !== undefined;
    this.#workspaceCheckpoints = this.#workspacePath === undefined
      ? undefined
      : options.workspaceCheckpointStore
        ?? new JsonWorkspaceCheckpointStore(
          options.workspaceCheckpointDirectory
            ?? join(this.#workspacePath, CLONE_DIRECTORY_NAME, "workspace-checkpoints"),
        );
    this.#isolatedWorkspaceRoot = resolve(options.isolatedWorkspaceRoot ?? join(tmpdir(), "clone-ai-isolated"));
    this.#handoffDirectory = options.handoffDirectory === undefined ? undefined : resolve(options.handoffDirectory);
  }

  async hydrate(): Promise<void> {
    if (this.#hydrated) {
      return;
    }
    // Always a full replay on a fresh process, by construction: the projection
    // lives only in memory, so there is nothing to resume into. Persisting a
    // watermark without the projection would let a restart skip events it has
    // no state for — the mistake this deliberately does not make.
    // 新进程按构造总是全量重放：投影只在内存里，没有可续接的对象。只存水位而不存投影，会让重启
    // 跳过它没有状态的事件——这里刻意不犯这个错。
    await this.#applySince(0, { rebuildMemoryQueue: true });
    this.#hydrated = true;
  }

  /**
   * Rebuilds the projection from the journal.
   *
   * A long-lived Runtime holds an in-memory projection that only grows through
   * its own writes. Another process — the Main Agent proposing a plan, a
   * maintenance script, a second daemon — appends to the same journal, and
   * those runs are invisible here until the projection is replayed. Anything
   * that watches for work created elsewhere must refresh before it looks.
   *
   * 从 Journal 重建投影。
   *
   * 长生命周期的 Runtime 持有的内存投影只会因它自己的写入而增长。另一个进程——正在
   * 提案的 Main Agent、维护脚本、第二个 daemon——会向同一本 Journal 追加事件，而那些 Run
   * 在重放之前对这里是不可见的。任何要观察"别处创建的工作"的组件，都必须先刷新再看。
   */
  async refresh(): Promise<void> {
    await this.#journal.reload?.();
    // Incremental when the journal supports it: another process's events are
    // applied on top of the projection already here instead of replaying the
    // whole history. One case cannot be done incrementally — a sequence at or
    // below what was already applied means the journal was replaced, truncated
    // or reordered, so the projection is rebuilt from zero.
    // 支持时走增量：别处的进程写入的事件叠加在已有投影上，而不是重放整段历史。只有一种情况无法增量——
    // 出现不大于已应用序号的事件，说明 Journal 被替换、截断或重排，此时从零重建投影。
    const applied = this.#appliedSequence;
    const incremental = applied > 0
      && this.#journal.listSince !== undefined
      && (await this.#journal.listSince(applied)).every((event) => event.sequence > applied);
    // A refresh that finds nothing new must still notice work created by
    // another process before the projection existed here: on a non-incremental
    // store the applied sequence stays 0, and "0 events after 0" is not a
    // reason to keep an empty projection.
    // 没有新事件的刷新，仍必须发现"投影建立之前由别的进程创建的工作"：在非增量存储上已应用序号
    // 始终为 0，而"0 之后有 0 个事件"并不能成为保留空投影的理由。
    const emptyProjectionWithoutHistory = this.#journal.listSince === undefined && (await this.#journal.list()).length > 0;
    this.#state = incremental && !emptyProjectionWithoutHistory ? this.#state : emptyProjection();
    await this.#applySince(incremental ? applied : 0, { rebuildMemoryQueue: false });
    this.#hydrated = true;
  }

  /**
   * Applies every event after `sequence` to the projection and remembers the
   * last sequence applied. The memory queue is only rebuilt when asked: it
   * rescans the journal itself, so refreshing it on every tick would undo the
   * point of incremental replay.
   * 把 `sequence` 之后的每个事件应用到投影，并记住最后应用的序号。只有在被要求时才重建记忆队列：
   * 它自己会重新扫描 Journal，每次 tick 都重建会让增量重放失去意义。
   */
  async #applySince(sequence: number, options: { rebuildMemoryQueue: boolean }): Promise<void> {
    const events = this.#journal.listSince === undefined
      ? (await this.#journal.list()).filter((event) => event.sequence > sequence)
      : await this.#journal.listSince(sequence);
    for (const event of events) this.#applyEvent(event);
    if (this.#appliedSequence < sequence) this.#appliedSequence = sequence;
    if (options.rebuildMemoryQueue) await this.#memory.rebuild();
  }

  /**
   * Recovers runs orphaned by a dead executor.
   *
   * A process killed mid-execution leaves its run in `running` (or `verifying`)
   * forever: the queue only picks up `queued`, so the lease being stealable
   * meant nothing — there was no work left in a claimable state to steal. This
   * is the missing half of the crash story: liveness is decided by the claim,
   * not guessed from the status.
   *
   * For execution, the probe is the claim: a run mid-execution with a
   * live lease belongs to whoever holds it and is left alone. A run whose
   * lease is gone has no executor —
   *
   *   - work with no started adapter or with an explicit trusted replay-safety
   *     guarantee can return to the queue;
   *   - unverified, external or irreversible work fails instead, because a retry cannot
   *     know whether the email was sent, and the honest outcome is a failed
   *     run the opportunity engine turns into a follow-up card for the owner;
   *   - a run orphaned mid-verification fails the same way: the work happened,
   *     the verdict did not, and a verdict that cannot be reconstructed must
   *     not be invented.
   *   - planning without a plan, a live claim, or a recent update fails after
   *     a conservative grace period, guarded by a conditional fenced write.
   *
   * Only stores that support claims can be probed; a single-process store has
   * no orphans by construction, and this method leaves those runs untouched.
   *
   * 恢复被死掉的执行者丢下的 Run。
   *
   * 执行中途被杀的进程会把它的 Run 永远留在 `running`（或 `verifying`）：队列只认
   * `queued`，因此"租约可抢占"毫无意义——根本没有留在可领取状态里的工作可抢。这是
   * 崩溃故事的缺失一半：活性由领取判定，而不是从状态猜测。
   *
   * 执行阶段的探针是领取：带着存活租约的执行中 Run 属于持有者，不去碰。租约已消失
   * 的 Run 没有执行者——
   *
   *   - 尚未启动 Adapter 或有可信重放安全保证的工作可以回到队列；
   *   - 无法保证重放安全、外部或不可逆的工作改为失败，因为重试无法知道邮件是否已发出，而诚实的结局是
   *     一个失败的 Run，由机会引擎转成给所有者的跟进卡片；
   *   - 在验证中途被丢下的 Run 同样失败：工作发生了，结论没有，而无法重建的结论
   *     绝不能被编造。
   *   - 规划阶段没有计划、存活领取且长时间未更新的 Run，在保守宽限期后以条件围栏写入标记失败。
   *
   * 只有支持领取的存储可被探测；单进程存储按构造没有孤儿，本方法不碰那些 Run。
   */
  async recoverOrphanedRuns(): Promise<Array<{ runId: string; action: "requeued" | "failed"; reason: string }>> {
    await this.hydrate();
    if (this.#journal.readClaim === undefined || this.#journal.claimRun === undefined
      || this.#journal.appendClaimed === undefined || this.#journal.releaseClaim === undefined) return [];
    const now = Date.now();
    const recovered: Array<{ runId: string; action: "requeued" | "failed"; reason: string }> = [];

    for (const candidate of Object.values(this.#state.runs)) {
      const planning = isOrphanedPlanningCandidate(candidate, now);
      if (!planning && candidate.status !== "running" && candidate.status !== "verifying") continue;
      // A run this process is still executing is not orphaned: its lease may
      // have lapsed because the machine slept, not because its executor died.
      // 本进程仍在执行的 Run 不是孤儿：租约失效可能是因为机器休眠，而不是执行者死亡。
      if (isRunExecutingInProcess(candidate.id)) continue;
      if (planning && this.#journal.appendClaimedIfUnchanged === undefined) continue;
      const claim = await this.#journal.readClaim(candidate.id);
      if (claim !== undefined && Date.parse(claim.leaseUntil) > now) continue;
      const ownerId = `recovery-${process.pid}-${randomUUID()}`;
      const acquired = await this.#journal.claimRun({ runId: candidate.id, ownerId, leaseMs: 60_000 });
      if (acquired === undefined) continue;
      try {
        await this.refresh();
        const run = this.#state.runs[candidate.id];
        if (planning) {
          // Use a fresh per-run snapshot: the in-memory projection may have
          // missed events from another writer. Compare its last sequence in
          // the same transaction as the fenced failure write.
          // 使用最新的单 Run 快照：内存投影可能遗漏其他写入者的事件。在围栏失败写入的
          // 同一事务中比较最后的序号。
          const history = this.#journal.listForRun === undefined
            ? (await this.#journal.list()).filter((event) => event.runId === candidate.id)
            : await this.#journal.listForRun(candidate.id);
          const state = history.filter((event) => event.type === "run.created" || event.type === "run.status_changed" || event.type === "plan.created")
            .reduce(reduceEvent, emptyProjection());
          const current = state.runs[candidate.id];
          const last = history.at(-1);
          if (current === undefined || last === undefined || !isOrphanedPlanningCandidate(current, now)) continue;
          const reason = "orphaned planning: no plan or live claim after the planning grace period";
          const event = await this.#journal.appendClaimedIfUnchanged!({
            type: "run.status_changed", taskId: current.taskId, runId: current.id,
            payload: { status: "failed", reason },
          }, { runId: current.id, ownerId }, last.sequence);
          if (event === undefined) continue;
          this.#state.runs[current.id] = current;
          this.#applyEvent(event);
          recovered.push({ runId: current.id, action: "failed", reason });
          continue;
        }
        if (run === undefined || (run.status !== "running" && run.status !== "verifying")) continue;
        const external = run.planId === undefined
          ? false
          : (this.#state.plans[run.planId]?.steps ?? []).some((step) => (
            step.risk === "external_side_effect" || step.risk === "irreversible"
            || step.subagents?.some((order) => order.risk === "external_side_effect" || order.risk === "irreversible")
          ));
        const history = this.#journal.listForRun === undefined
          ? await this.#journal.list()
          : await this.#journal.listForRun(run.id);
        const dispatches = history.filter((event) => event.runId === run.id
          && (event.type === "execution.started" || event.type === "subagent.dispatched" || event.type === "subagent.resumed"));
        const unsafeReplay = dispatches.some((event) => (event.payload as { retrySafeAfterInterruption?: boolean }).retrySafeAfterInterruption !== true);
        const failed = run.status === "verifying" || external || unsafeReplay;
        const reason = run.status === "verifying"
          ? "executor died while verifying; the verdict cannot be reconstructed"
          : external
            ? "executor died with external-effect steps; a retry could duplicate the side effect"
            : unsafeReplay
              ? "executor died after a worker without a replay-safety guarantee started; inspect possible side effects before retrying"
              : "executor died; lease expired, work returned to the queue";
        const event = await this.#journal.appendClaimed({
          type: "run.status_changed", taskId: run.taskId, runId: run.id,
          payload: { status: failed ? "failed" : "queued", activeStepId: run.activeStepId, reason },
        }, { runId: run.id, ownerId });
        this.#applyEvent(event);
        recovered.push({ runId: run.id, action: failed ? "failed" : "requeued", reason });
      } finally {
        await this.#journal.releaseClaim({ runId: candidate.id, ownerId }).catch(() => undefined);
      }
    }
    return recovered;
  }

  async acceptTrigger(input: Omit<Trigger, "id" | "occurredAt">): Promise<{ task: Task; run: Run }> {
    await this.hydrate();

    const trigger: Trigger = { ...input, id: randomUUID(), occurredAt: new Date().toISOString() };
    const task: Task = {
      id: randomUUID(),
      triggerId: trigger.id,
      title: trigger.summary,
      objective: trigger.summary,
      acceptanceCriteria: ["A plan exists", "Execution is verified or explicitly blocked"],
      createdAt: new Date().toISOString(),
    };
    const run: Run = {
      id: randomUUID(),
      taskId: task.id,
      status: "created",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    await this.recordBatch([
      { type: "trigger.received", payload: trigger },
      { type: "task.created", taskId: task.id, payload: task },
      { type: "run.created", taskId: task.id, runId: run.id, payload: run },
      { type: "run.status_changed", taskId: task.id, runId: run.id, payload: { status: "planning" } },
    ]);
    return { task, run: this.requireRun(run.id) };
  }

  async attachPlan(runId: string, input: Omit<WorkPlan, "id" | "runId" | "createdAt">): Promise<WorkPlan> {
    await this.hydrate();
    const run = this.requireRun(runId);
    if (run.status !== "planning") {
      throw new Error(`A plan can only be attached while planning; run is ${run.status}.`);
    }
    // A write step must name a write scope. There is no default folder: a step
    // that names no target keeps no write scope, and the authority policy
    // denies it instead of the Kernel inventing a workspace grant.
    // 写入步骤必须点名一个写 Scope。没有默认文件夹：没有点名目标的步骤不携带写 Scope，
    // 由权限策略拒绝它，而不是让 Kernel 发明一个工作区授权。
    const task = this.requireTask(run.taskId);
    // Order-level scopes narrow each Worker's write roots. The step carries
    // their union for policy approval and final verification.
    // 工作单级 Scope 收窄每个 Worker 的写入根。步骤携带它们的并集，用于策略审批与最终验证。
    const withOrderScopes = input.steps.map((step) => {
      const orderScopes = step.subagents?.flatMap((order) => order.scopes ?? []) ?? [];
      if (orderScopes.length === 0) return step;
      return { ...step, scopes: mergeScopes([...(step.scopes ?? []), ...orderScopes]) };
    });
    const steps = this.#workspaceWritable
      ? withOrderScopes
      : ensureWriteScopes(withOrderScopes, {
        requestText: `${task.title}\n${task.objective}`,
      });
    assertPlanIsExecutable(steps, this.#knownAgentIds?.());

    const plan: WorkPlan = { ...input, steps, id: randomUUID(), runId, createdAt: new Date().toISOString() };
    await this.recordIfStatus([
      { type: "plan.created", taskId: run.taskId, runId, payload: plan },
      { type: "run.status_changed", taskId: run.taskId, runId, payload: { status: "queued" } },
    ], run.id, "planning");
    return plan;
  }

  /**
   * Close a run that can no longer proceed (for example a rejected plan
   * proposal). A journaled terminal status keeps the projection honest;
   * abandoned runs must not linger as if they were still planning.
   * 关闭无法继续的 Run（例如被拒绝的计划提案）。记入 Journal 的终态让投影保持诚实；
   * 被放弃的 Run 不能像仍在规划中一样滞留。
   */
  async failRun(runId: string, reason: string): Promise<void> {
    await this.hydrate();
    const run = this.requireRun(runId);
    if (run.status === "completed" || run.status === "failed" || run.status === "cancelled") {
      throw new Error(`Run ${runId} already reached terminal status ${run.status}.`);
    }
    assertTransition(run.status, "failed");
    await this.recordIfStatus([{
      type: "run.status_changed",
      taskId: run.taskId,
      runId,
      payload: { status: "failed", reason: redactAuditText(reason) },
    }], run.id, run.status);
  }

  async grantApproval(runId: string, stepId: string, note?: string): Promise<ApprovalGrant> {
    await this.hydrate();
    const run = this.requireRun(runId);
    if (run.status === "completed" || run.status === "failed" || run.status === "cancelled") {
      throw new Error(`Run ${runId} already reached terminal status ${run.status}.`);
    }
    const plan = this.requirePlan(run);
    if (!plan.steps.some((step) => step.id === stepId)) {
      throw new Error(`Step ${stepId} is not part of run ${runId}.`);
    }

    const approval: ApprovalGrant = {
      id: randomUUID(),
      runId,
      stepId,
      grantedAt: new Date().toISOString(),
      grantedBy: "user",
      note,
    };
    await this.recordIfStatus([{ type: "approval.granted", taskId: run.taskId, runId, payload: approval }], run.id, run.status);
    return approval;
  }

  /**
   * Execute one action through a configured action connector and record the
   * Kernel's receipt. The exact approval for the owning step is mandatory, and
   * every required scope must already be covered by the step or work order.
   * 通过已配置的动作连接器执行一个动作，并记录 Kernel 的 Receipt。所属步骤的精确审批
   * 必不可少，且每个所需 Scope 必须已被步骤或工作单覆盖。
   */
  async executeConnectorAction(input: {
    runId: string;
    stepId: string;
    connectorId: string;
    action: string;
    arguments: Record<string, unknown>;
    workOrderId?: string;
    signal?: AbortSignal;
  }): Promise<ConnectorActionReceipt> {
    await this.hydrate();
    const run = this.requireRun(input.runId);
    if (run.status === "completed" || run.status === "failed" || run.status === "cancelled") {
      throw new Error(`Run ${run.id} already reached terminal status ${run.status}.`);
    }
    const plan = this.requirePlan(run);
    const step = plan.steps.find((candidate) => candidate.id === input.stepId);
    if (step === undefined) throw new Error(`Step ${input.stepId} is not part of run ${run.id}.`);
    const workOrder = input.workOrderId === undefined
      ? undefined
      : step.subagents?.find((candidate) => candidate.id === input.workOrderId);
    if (input.workOrderId !== undefined && workOrder === undefined) {
      throw new Error(`Work order ${input.workOrderId} is not part of step ${step.id}.`);
    }
    if (this.#state.approvals[approvalKey(run.id, step.id)] === undefined) {
      throw new Error(`Connector action requires the owner's exact approval for step ${step.id}.`);
    }
    const effectiveRisk = workOrder?.risk ?? step.risk;
    if (effectiveRisk !== "external_side_effect" && effectiveRisk !== "irreversible") {
      throw new Error(`Step ${step.id} is ${effectiveRisk}; connector actions require external_side_effect or irreversible risk.`);
    }
    const registry = this.#actionConnectors;
    if (registry === undefined) {
      throw new Error("No governed action connectors are configured.");
    }
    const found = registry.get(input.connectorId, input.action);
    if (found === undefined) {
      throw new Error(`Unknown connector action: ${input.connectorId}/${input.action}.`);
    }
    if (riskRank(found.definition.risk) > riskRank(effectiveRisk)) {
      throw new Error(
        `Connector action ${found.connector.id}/${found.definition.name} is ${found.definition.risk}, `
        + `but step ${step.id} is only ${effectiveRisk}.`,
      );
    }
    const scopes = workOrder?.scopes ?? step.scopes ?? [];
    for (const required of found.definition.requiredScopes) {
      if (!scopes.some((grant) => scopeCovers(grant, required))) {
        throw new Error(
          `Step ${step.id} does not declare a scope covering ${required.domain}:${required.resource}:${required.access} `
          + `for connector action ${found.connector.id}/${found.definition.name}.`,
        );
      }
    }
    const args = validateConnectorActionArguments(input.arguments);
    const existingReceipt = (this.#state.evidenceByRun[run.id] ?? []).find((item) => (
      item.stepId === step.id
      && (workOrder === undefined ? item.workOrderId === undefined : item.workOrderId === workOrder.id)
      && item.kind === "receipt"
    ));
    if (existingReceipt !== undefined) {
      throw new Error(`Step ${step.id} already has a receipt; a new external action needs a new approved step.`);
    }
    if (input.signal?.aborted === true) {
      throw new Error("Connector action was cancelled before it started.");
    }
    const operationId = createHash("sha256")
      .update(JSON.stringify({
        runId: run.id,
        stepId: step.id,
        workOrderId: workOrder?.id,
        connectorId: found.connector.id,
        action: found.definition.name,
        arguments: args,
      }))
      .digest("hex");
    let result;
    try {
      result = await found.connector.execute(found.definition.name, args, {
        operationId,
        signal: input.signal ?? new AbortController().signal,
      });
    } catch (error: unknown) {
      const reason = redactAuditText(error instanceof Error ? error.message : String(error));
      throw new Error(`Connector ${found.connector.id}/${found.definition.name} failed: ${reason}`);
    }
    if (result === null || typeof result !== "object") {
      throw new Error(`Connector ${found.connector.id}/${found.definition.name} returned an invalid result.`);
    }
    if (result.ok !== true) {
      const reason = redactAuditText(result.error ?? result.summary ?? "The connector reported failure.");
      throw new Error(`Connector ${found.connector.id}/${found.definition.name} failed: ${reason}`);
    }
    if (typeof result.summary !== "string" || result.summary.trim().length === 0) {
      throw new Error(`Connector ${found.connector.id}/${found.definition.name} returned no summary.`);
    }
    if (typeof result.locator !== "string" || result.locator.trim().length === 0) {
      throw new Error(`Connector ${found.connector.id}/${found.definition.name} returned no durable receipt locator.`);
    }
    const summary = redactAuditText(sanitizeObserved(result.summary)).slice(0, 2_000);
    const locator = redactAuditText(result.locator.trim()).slice(0, 2_000);
    const recordedAt = new Date().toISOString();
    const receipt: ConnectorActionReceipt = {
      operationId,
      connectorId: found.connector.id,
      action: found.definition.name,
      status: "completed",
      summary,
      locator,
      recordedAt,
    };
    const evidence: Evidence = {
      id: randomUUID(),
      runId: run.id,
      stepId: step.id,
      ...(workOrder === undefined ? {} : { workOrderId: workOrder.id }),
      producedBy: `connector:${found.connector.id}`,
      origin: "kernel",
      kind: "receipt",
      summary: `Connector ${found.connector.id} completed "${found.definition.name}" (operation ${operationId}): ${summary}`,
      locator,
      createdAt: recordedAt,
    };
    await this.record({ type: "evidence.recorded", taskId: run.taskId, runId: run.id, payload: evidence });
    return receipt;
  }

  /** The governed action descriptors this runtime can offer to an approved worker. 本 Runtime 可向已批准 Worker 提供的受治理动作描述。 */
  connectorActions(): readonly ConnectorActionDescriptor[] {
    return this.#actionConnectors?.list() ?? [];
  }

  async execute(runId: string, agents: AgentRegistry, guard: ExecutionGuard = {}): Promise<DispatchResult> {
    return this.withExecutionGuard(runId, guard, () => this.executeOwned(runId, agents));
  }

  /**
   * Fire-and-forget owner notice. A notification is not authority: a failing
   * notifier must never change the run's outcome.
   * 即发即忘的所有者通知。通知不是权限：失败的通知器绝不能改变 Run 的结果。
   */
  #notifyOwnerDecision(notice: OwnerDecisionNotice, key: string): void {
    if (this.#decisionNotices.has(key)) return;
    this.#decisionNotices.add(key);
    try {
      this.#ownerDecisionNotifier?.(notice);
    } catch {
      // A notification is a courtesy, not part of the execution contract.
      // 通知是礼貌，不是执行契约的一部分。
    }
  }

  private async executeOwned(runId: string, agents: AgentRegistry): Promise<DispatchResult> {
    await this.hydrate();
    let run = this.requireRun(runId);
    const task = this.requireTask(run.taskId);
    const plan = this.requirePlan(run);

    if (run.status !== "queued" && run.status !== "waiting_approval" && run.status !== "running") {
      throw new Error(`Run ${run.id} cannot execute while ${run.status}.`);
    }

    for (const step of plan.steps) {
      if (this.stepHasCompletedEvidence(run.id, step)) {
        continue;
      }

      const approved = this.#state.approvals[approvalKey(run.id, step.id)] !== undefined;
      const decision = this.#policy.evaluate({ run, task, step, approved });
      await this.record({ type: "policy.decided", taskId: task.id, runId: run.id, payload: { stepId: step.id, decision } });

      let policyOverride = false;
      if (decision.outcome === "denied") {
        if (approved) {
          // The owner already approved this exact step: that is the last
          // authority, so a hard denial is overridden for this step.
          // 所有者已经批准了这一步：那是最后权威，因此本步骤的硬拒绝被覆盖。
          policyOverride = true;
        } else {
          const judged = this.#policyJudge === undefined
            ? { decision: "ask" as const, reason: "No execution judge is configured; the owner decides.", unavailable: true }
            : await this.#policyJudge({ objective: task.objective, taskTitle: task.title, step, reason: decision.reason });
          if (judged.decision === "deny") {
            await this.changeStatus(run.id, "failed", step.id, `AI judge denied: ${judged.reason}`);
            return { run: this.requireRun(run.id), status: "failed" };
          }
          if (judged.decision === "ask") {
            await this.record({
              type: "approval.requested",
              taskId: task.id,
              runId: run.id,
              payload: {
                stepId: step.id,
                channel: "desktop",
                judge: "model",
                judgeReason: judged.reason,
                requestedAt: new Date().toISOString(),
              },
            });
            this.#notifyOwnerDecision(
              { kind: "approval", title: task.title, detail: `${step.title}：${judged.reason}` },
              `${run.id}:${step.id}:approval`,
            );
            await this.changeStatus(run.id, "waiting_approval", step.id);
            return { run: this.requireRun(run.id), status: "waiting_approval" };
          }
          // ALLOW: record the judge's approval before dispatch. The
          // approval-before-execution invariant sees it like an owner grant.
          // ALLOW：在派发前记录裁判审批。执行前必须有审批的不变量会像看待所有者批准
          // 一样看待它。
          await this.record({
            type: "approval.granted",
            taskId: task.id,
            runId: run.id,
            payload: {
              id: randomUUID(),
              runId: run.id,
              stepId: step.id,
              grantedAt: new Date().toISOString(),
              grantedBy: "model_judge" as const,
              note: judged.reason,
            },
          });
          policyOverride = true;
        }
      }
      if (decision.outcome === "approval_required") {
        this.#notifyOwnerDecision(
          { kind: "approval", title: task.title, detail: `${step.title}：${decision.reason}` },
          `${run.id}:${step.id}:approval`,
        );
        await this.changeStatus(run.id, "waiting_approval", step.id);
        return { run: this.requireRun(run.id), status: "waiting_approval" };
      }

      // 全部放行 waives the external/irreversible gate without a prompt. The
      // invariant still requires an approval grant before execution, so record
      // the policy's approval explicitly; the audit then says who allowed it.
      // 「全部放行」免除了外部/不可逆确认。不变量仍要求执行前有审批，因此显式记录
      // 策略审批；审计因此知道是谁允许的。
      const needsRiskApproval = step.risk === "external_side_effect" || step.risk === "irreversible";
      if (needsRiskApproval && !approved && decision.riskWaived === true) {
        await this.record({
          type: "approval.granted",
          taskId: task.id,
          runId: run.id,
          payload: {
            id: randomUUID(),
            runId: run.id,
            stepId: step.id,
            grantedAt: new Date().toISOString(),
            grantedBy: "standing_policy" as const,
            note: `Owner autonomy: ${decision.reason}`,
          },
        });
      }

      if (this.requireRun(run.id).status !== "running") {
        await this.changeStatus(run.id, "running", step.id);
      }
      run = this.requireRun(run.id);

      try {
        if (step.subagents !== undefined) {
          await this.executeSubagents({ run, task, step, agents, policyDecision: decision, ...(policyOverride ? { policyOverride: true } : {}) });
        } else {
          await this.executeSingleAgent({ run, task, step, agents, policyDecision: decision, ...(policyOverride ? { policyOverride: true } : {}) });
        }
      } catch (error: unknown) {
        // A work order produced an answer but not its promised artifact, and the
        // judge asked for the owner. `running -> verifying -> waiting_review` is
        // the existing transition path; the review API reads the run-level
        // verification recorded here. It is deliberately not an `execution.failed`.
        // 工作单给出了回答但缺少承诺的产物，裁判请所有者决定。`running -> verifying ->
        // waiting_review` 是现有转换路径；复核 API 读取这里记录的 Run 级验证。它刻意不是
        // `execution.failed`。
        if (error instanceof SubagentReviewRequired) {
          this.#notifyOwnerDecision(
            { kind: "review", title: task.title, detail: `${step.title}：需要你决定是否接受已有证据` },
            `${run.id}:${step.id}:review`,
          );
          await this.changeStatus(run.id, "verifying", step.id);
          const verification: VerificationResult = {
            runId: run.id,
            passed: false,
            needsReview: true,
            unverifiedCriteria: error.verification.unverifiedCriteria ?? [],
            summary: error.verification.summary,
            checkedEvidenceIds: error.verification.checkedEvidenceIds,
            createdAt: new Date().toISOString(),
          };
          await this.record({
            type: "verification.completed",
            taskId: task.id,
            runId: run.id,
            payload: verification,
          });
          await this.changeStatus(run.id, "waiting_review", step.id);
          // Stop sibling work orders that may still be running: the run is
          // waiting for the owner, and further writes would change the record
          // being reviewed.
          // 停止可能仍在运行的同级工作单：Run 正在等待所有者，继续写入会改变正在复核的记录。
          this.#cancellationControllers.get(run.id)?.abort();
          return { run: this.requireRun(run.id), status: "waiting_review", verification };
        }
        // Persist why the step stopped, including the failure category when a
        // worker supplied one. "failed" without a reason is not actionable.
        // 持久化步骤停止的真实原因，并在 Worker 提供时保留失败分类；
        // 只有状态、没有原因的 "failed" 无法让所有者采取下一步。
        const message = redactAuditText(error instanceof Error ? error.message : "Unknown execution failure.");
        const report = error instanceof WorkerFailure ? error.report : undefined;
        await this.record({
          type: "execution.failed",
          taskId: task.id,
          runId: run.id,
          payload: {
            stepId: step.id,
            message,
            ...(report === undefined ? {} : { report }),
          },
        });
        await this.changeStatus(run.id, "failed", step.id, message);
        return { run: this.requireRun(run.id), status: "failed" };
      }
    }

    await this.changeStatus(run.id, "verifying");
    const verification = await this.#verifier.verify({
      run: this.requireRun(run.id),
      task,
      plan,
      evidence: this.#state.evidenceByRun[run.id] ?? [],
    });
    const status: RunStatus = verification.needsReview ? "waiting_review" : verification.passed ? "completed" : "failed";
    if (status === "waiting_review") {
      this.#notifyOwnerDecision(
        { kind: "review", title: task.title, detail: verification.summary.slice(0, 240) },
        `${run.id}:verification:review`,
      );
    }
    const evidence = this.#state.evidenceByRun[run.id] ?? [];
    await this.recordBatch([
      { type: "verification.completed", taskId: task.id, runId: run.id, payload: verification },
      { type: "run.status_changed", taskId: task.id, runId: run.id, payload: { status, ...(status === "failed" ? { reason: verification.summary.slice(0, 500) } : {}) } },
      ...(status === "completed" || status === "failed" ? [this.#memory.requestEvent(run, task, evidence, status)] : []),
    ]);
    if (status === "completed" || status === "failed") this.#memory.enqueue(this.requireRun(run.id), task, evidence, status);
    return { run: this.requireRun(run.id), status, verification };
  }

  async reviewVerification(runId: string, decision: "accept" | "reject", guard: ExecutionGuard = {}): Promise<DispatchResult> {
    return this.withExecutionGuard(runId, guard, () => this.reviewVerificationOwned(runId, decision));
  }

  private async withExecutionGuard<T>(runId: string, guard: ExecutionGuard, operation: () => Promise<T>): Promise<T> {
    if (this.#executionGuards.has(runId)) throw new Error(`Run ${runId} is already executing in this runtime.`);
    const controller = new AbortController();
    const abort = (): void => controller.abort();
    guard.signal?.addEventListener("abort", abort, { once: true });
    if (guard.signal?.aborted) controller.abort();
    this.#executionGuards.set(runId, { ...guard, signal: controller.signal });
    this.#cancellationControllers.set(runId, controller);
    activeRunExecutions.set(runId, (activeRunExecutions.get(runId) ?? 0) + 1);
    try {
      return await operation();
    } finally {
      guard.signal?.removeEventListener("abort", abort);
      this.#cancellationControllers.delete(runId);
      this.#executionGuards.delete(runId);
      const remaining = (activeRunExecutions.get(runId) ?? 1) - 1;
      if (remaining <= 0) activeRunExecutions.delete(runId);
      else activeRunExecutions.set(runId, remaining);
    }
  }

  private async reviewVerificationOwned(runId: string, decision: "accept" | "reject"): Promise<DispatchResult> {
    await this.hydrate();
    const run = this.requireRun(runId);
    const previous = this.#state.verificationByRun[runId];
    if (run.status !== "waiting_review" || previous?.needsReview !== true || previous.passed) {
      throw new Error(`Run ${runId} is not waiting for review.`);
    }
    const verification: VerificationResult = {
      ...previous,
      passed: decision === "accept",
      needsReview: false,
      reviewedBy: "owner",
      summary: `${previous.summary} Owner ${decision === "accept" ? "accepted" : "rejected"} the unverified criteria.`,
      createdAt: new Date().toISOString(),
    };
    const status: RunStatus = decision === "accept" ? "completed" : "failed";
    const task = this.requireTask(run.taskId);
    const evidence = this.#state.evidenceByRun[runId] ?? [];
    await this.recordBatch([
      { type: "verification.completed", taskId: run.taskId, runId, payload: verification },
      { type: "run.status_changed", taskId: run.taskId, runId, payload: { status, ...(status === "failed" ? { reason: verification.summary.slice(0, 500) } : {}) } },
      ...[this.#memory.requestEvent(run, task, evidence, status)],
    ]);
    this.#memory.enqueue(this.requireRun(runId), task, evidence, status);
    return { run: this.requireRun(runId), status, verification };
  }

  getRun(runId: string): Run {
    return this.requireRun(runId);
  }

  /**
   * Where a run is, step by step: which steps exist, which have evidence, and
   * what the active one last said. A `running` status alone cannot tell an
   * owner whether a three-step plan is on step one or three.
   * Run 的逐步位置：有哪些步骤、哪些已有证据、进行中的那一步最后说了什么。仅凭 `running` 状态，
   * 所有者无法判断一个三步计划走到第一步还是第三步。
   */
  getRunProgress(runId: string): { status: RunStatus; activeStepId?: string; steps: Array<{ stepId: string; completed: boolean; lastMessage?: string; at?: string }> } {
    const run = this.requireRun(runId);
    const plan = run.planId === undefined ? undefined : this.#state.plans[run.planId];
    const steps = (plan?.steps ?? []).map((step) => {
      const activity = Object.entries(this.#state.stepActivity)
        .filter(([key]) => key.startsWith(`${runId}:${step.id}`))
        .map(([, value]) => value)
        .sort((left, right) => right.at.localeCompare(left.at))[0];
      return {
        stepId: step.id,
        completed: this.stepHasCompletedEvidence(runId, step),
        ...(activity === undefined ? {} : { lastMessage: activity.message, at: activity.at }),
      };
    });
    return { status: run.status, ...(run.activeStepId === undefined ? {} : { activeStepId: run.activeStepId }), steps };
  }

  /** Read-only view of every run in the projection, oldest first. 投影中全部 Run 的只读视图，按创建时间升序。 */
  listRuns(): Run[] {
    return Object.values(this.#state.runs)
      .map((run) => ({ ...run }))
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  }

  getSubagentsForRun(runId: string): SubagentRun[] {
    return Object.values(this.#state.subagents)
      .filter((subagent) => subagent.runId === runId)
      .sort((left, right) => left.startedAt.localeCompare(right.startedAt));
  }

  /**
   * Event types for one run. Served from the in-memory projection's journal
   * position is not possible (the projection keeps state, not a per-run log),
   * so this stays a journal read; it is scoped to callers diagnosing a single
   * run, not to the dispatch loop.
   * 单个 Run 的事件类型。投影保存的是状态而非逐 Run 日志，因此这里仍需读 Journal；它服务于诊断
   * 单个 Run 的调用方，不在派发循环中。
   */
  async getEventsForRun(runId: string): Promise<readonly string[]> {
    const events = this.#journal.listForRun === undefined ? await this.#journal.list() : await this.#journal.listForRun(runId);
    return events.filter((event) => event.runId === runId).map((event) => event.type);
  }

  async cancel(runId: string, agents: AgentRegistry): Promise<Run> {
    await this.hydrate();
    const run = this.requireRun(runId);
    const running = this.getSubagentsForRun(runId).filter((item) => item.status === "running");
    if (this.#journal.cancelRun !== undefined) {
      await this.#journal.cancelRun(runId);
      this.#cancellationControllers.get(runId)?.abort();
      await this.refresh();
    } else {
      if (run.status === "completed" || run.status === "failed" || run.status === "cancelled") {
        throw new Error(`Run ${run.id} cannot be cancelled while ${run.status}.`);
      }
      this.#cancellationControllers.get(runId)?.abort();
      const events = [
        ...running.map((subagent) => ({
          type: "subagent.cancelled" as const, taskId: run.taskId, runId,
          payload: { workOrderId: subagent.workOrderId, message: "Cancellation requested; worker shutdown is best effort." },
        })),
        { type: "run.status_changed" as const, taskId: run.taskId, runId, payload: { status: "cancelled", activeStepId: run.activeStepId } },
      ];
      const recorded = this.#journal.appendBatch === undefined
        ? await Promise.all(events.map((event) => this.#journal.append(event)))
        : await this.#journal.appendBatch(events);
      for (const event of recorded) this.#applyEvent(event);
    }
    for (const subagent of running) {
      const adapter = agents.get(subagent.agentId);
      if (subagent.sessionId !== undefined && adapter?.cancel !== undefined
        && (subagent.providerId === undefined || subagent.providerId === adapter.providerId)) {
        await adapter.cancel(subagent.sessionId).catch(() => undefined);
      }
    }
    return this.requireRun(runId);
  }

  /**
   * Records the curated local memories that were actually supplied to this run.
   * 记录实际被筛选并提供给当前 Run 的本地 Memory。
   */
  async recordMemoryRecall(runId: string, query: string, memories: Array<{ id: string; summary: string; score: number; matchedTerms: string[] }>): Promise<void> {
    await this.hydrate();
    const run = this.requireRun(runId);
    if (memories.length === 0) return;
    await this.record({
      type: "memory.recalled",
      taskId: run.taskId,
      runId,
      payload: { query, memories },
    });
  }

  /** What the machine can take right now; the Main Agent may read it, never set it. 机器此刻能承受多少；主 Agent 可以读，不能设置。 */
  capacity(): CapacitySnapshot {
    return this.#capacityGate.snapshot();
  }

  /** The workspace this Runtime supervises, when one was supplied. 本 Runtime 监督的工作区（提供时）。 */
  get workspacePath(): string | undefined {
    return this.#workspacePath;
  }

  private sourceAssignment(input: { run: Run; task: Task; step: PlanStep }): Pick<ExecutionAssignment, "sourceChecks" | "authorizeSourceWrite"> {
    const { run, task, step } = input;
    if (step.sourceWorkspace === undefined) return {};
    const approved = this.#state.approvals[approvalKey(run.id, step.id)]?.grantedBy === "user";
    const authorizeSourceWrite = (target: string): string | undefined => {
      const decision = this.#policy.evaluate({ run, task, step: {
        ...step, scopes: [{ domain: "files", resource: target, access: "write" }],
      }, approved });
      return decision.outcome === "allowed" ? undefined : decision.reason;
    };
    const check = this.#checkNamed;
    const names = [...new Set(step.acceptanceCriteria.flatMap((criterion) => approvedCheckName(criterion) ?? []))];
    if (check === undefined || names.length === 0) return { authorizeSourceWrite };
    return {
      authorizeSourceWrite,
      sourceChecks: {
        names,
        run: async (name, signal) => names.includes(name)
          ? check(name, { run, task, step }, { output: true, signal })
          : { unavailable: "this check is absent from the step's acceptance criteria" },
      },
    };
  }

  /**
   * The worker-facing action port exists only for an approved external step
   * whose declared scopes cover at least one configured connector action. The
   * port re-checks everything when called; passing it is not authority.
   * Worker 可见的动作端口只存在于已批准的外部步骤，且该步骤声明的 Scope 至少覆盖
   * 一个已配置的连接器动作。端口在调用时会重新核对全部条件；传入端口本身不是权限。
   */
  private connectorActionPort(input: { run: Run; step: PlanStep; workOrder?: SubagentWorkOrder }): ConnectorActionPort | undefined {
    if (this.#actionConnectors === undefined) return undefined;
    if (this.#state.approvals[approvalKey(input.run.id, input.step.id)] === undefined) return undefined;
    const effectiveRisk = input.workOrder?.risk ?? input.step.risk;
    if (effectiveRisk !== "external_side_effect" && effectiveRisk !== "irreversible") return undefined;
    const scopes = input.workOrder?.scopes ?? input.step.scopes ?? [];
    if (scopes.length === 0) return undefined;
    const actions = this.#actionConnectors.list().filter((descriptor) => (
      riskRank(descriptor.risk) <= riskRank(effectiveRisk)
      && descriptor.requiredScopes.every((required) => scopes.some((grant) => scopeCovers(grant, required)))
    ));
    if (actions.length === 0) return undefined;
    return {
      actions,
      execute: async (request) => {
        const receipt = await this.executeConnectorAction({
          runId: input.run.id,
          stepId: input.step.id,
          ...(input.workOrder === undefined ? {} : { workOrderId: input.workOrder.id }),
          connectorId: request.connectorId,
          action: request.action,
          arguments: request.arguments,
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        });
        return { ok: true, summary: receipt.summary, locator: receipt.locator };
      },
    };
  }

  private async executeSingleAgent(input: { run: Run; task: Task; step: PlanStep; agents: AgentRegistry; policyDecision: PolicyDecision; policyOverride?: boolean }): Promise<void> {
    const workspace = input.step.sourceWorkspace ?? this.#workspacePath;
    // A read-only single-agent step never writes workspace files, so it must
    // not hold the whole-workspace write lease: otherwise a Main Agent fanning
    // out two read-only dispatches still serializes them on the lock.
    // 只读单 Agent 步骤不写工作区文件，因此不能占整工作区写租约：否则主 Agent 派出的两个
    // 只读派发仍会在锁上串行。
    if (workspace === undefined || input.step.risk === "read_only") {
      return await this.withCapacity(input.run.id, () => this.executeSingleAgentUnlocked(input));
    }
    const lockFile = writeScopeLockFile(this.#workspaceLockFile, workspace);
    const release = lockFile === undefined
      ? undefined
      : await writeScopeLock.acquire(lockFile, ["*"], { signal: this.#executionGuards.get(input.run.id)?.signal });
    try {
      return await this.withCapacity(input.run.id, () => this.executeSingleAgentUnlocked(input));
    } finally {
      if (release !== undefined) await release().catch(() => undefined);
    }
  }

  private async executeSingleAgentUnlocked(input: { run: Run; task: Task; step: PlanStep; agents: AgentRegistry; policyDecision: PolicyDecision; policyOverride?: boolean }): Promise<void> {
    const agentId = input.step.agentId;
    if (agentId === undefined) {
      throw new Error(`Plan step ${input.step.id} has no executor.`);
    }
    const adapter = input.agents.get(agentId);
    if (adapter === undefined) {
      throw new Error(`No adapter is registered for agent ${agentId}.`);
    }
    const capabilities = await adapter.capabilities();
    const missingCapabilities = (input.step.requiredCapabilities ?? []).filter(
      (capability) => !capabilities.work.includes(capability),
    );
    if (missingCapabilities.length > 0) {
      throw new Error(
        `Agent ${agentId} cannot execute step ${input.step.id}; missing capabilities: ${missingCapabilities.join(", ")}.`,
      );
    }
    const memoryContext = await this.compileMemoryContext({ run: input.run, task: input.task, step: input.step });
    const connectorActionPort = this.connectorActionPort({ run: input.run, step: input.step });
    const handoffWorkspace = input.step.sourceWorkspace ?? this.#workspacePath;
    await this.withExecutionWorkspace(input.step, input.step.risk, `${input.run.id}-${input.step.id}`, async (workspace) => {
      const workspaceHandoff = await this.workspaceHandoffFor(handoffWorkspace, new Set());
      const assignment: ExecutionAssignment = {
        run: input.run,
        task: input.task,
        step: input.step,
        executor: { agentId: adapter.id, providerId: adapter.providerId },
        ...this.sourceAssignment(input),
        ...(memoryContext === undefined ? {} : { memoryContext }),
        ...(workspaceHandoff === undefined ? {} : { workspaceHandoff }),
        failureCatalog: this.#failureCatalog,
        ...(input.policyDecision.unrestrictedDomains === undefined || input.policyDecision.unrestrictedDomains.length === 0
          ? {}
          : { unrestrictedDomains: input.policyDecision.unrestrictedDomains }),
        ...(input.policyDecision.workspaceWriteAllowed === true ? { workspaceWriteAllowed: true } : {}),
        ...(input.policyOverride === true ? { policyOverride: true } : {}),
        ...(connectorActionPort === undefined ? {} : { connectorActionPort }),
        ...this.assignmentWorkspaceFields(workspace),
      };
      const executionAuthorization = evidenceAuthorization(capabilities);
      await this.record({
        type: "execution.started",
        taskId: input.task.id,
        runId: input.run.id,
        payload: {
          stepId: input.step.id,
          adapterId: adapter.id,
          providerId: adapter.providerId,
          retrySafeAfterInterruption: capabilities.retrySafeAfterInterruption === true,
          // The authorization snapshot makes the journal self-auditing: a later
          // replay can verify every recorded evidence kind against what this
          // adapter was actually allowed to record at dispatch time.
          // 授权快照让 Journal 可以自审计：事后重放能对照派发时该 Adapter 实际被允许的
          // 证据类型，校验每一条已记录的 Evidence。
          authorizedEvidenceKinds: [...executionAuthorization],
          ...(connectorActionPort === undefined
            ? {}
            : { trustedReceiptProducers: trustedReceiptProducers(connectorActionPort) }),
          memoryItemIds: memoryContext?.items.map((item) => item.id) ?? [],
          ...(workspace.path === undefined ? {} : { workspacePath: workspace.path }),
          ...isolationAudit(workspace),
        },
      });
      const completion = await this.consumeExecutionEvents(adapter, assignment, executionAuthorization);
      if (completion === undefined) {
        throw new Error(`Agent ${agentId} ended without an explicit completion event.`);
      }
      // A step's answer is part of its record, not a transient delta. The
      // subagent path kept its summary in `subagent.completed`; a single-agent
      // step dropped it, so a review could show criteria and evidence but never
      // the result it was asking the owner to accept.
      // 步骤的回答属于它的记录，不是瞬时增量。subagent 路径把摘要留在 `subagent.completed`；
      // 单 Agent 步骤把它丢掉，于是复核只能显示标准与证据，却显示不了它请所有者接受的结果。
      await this.record({
        type: "execution.completed",
        taskId: input.task.id,
        runId: input.run.id,
        payload: { stepId: input.step.id, agentId, summary: redactAuditText(completion) },
      });
      if (!this.stepHasCompletedEvidence(input.run.id, input.step)) {
        throw new Error(`Agent ${agentId} completed step ${input.step.id} without evidence.`);
      }
      await this.settleIsolatedWorkspace({
        workspace,
        run: input.run,
        task: input.task,
        step: input.step,
      });
      // A handoff write failure must not turn a verified completion into a failure.
      // 交接写入失败不得把一次已验证的完成变成失败。
      await this.recordWorkspaceHandoff({
        workspacePath: handoffWorkspace,
        run: input.run,
        task: input.task,
        executionId: input.step.id,
        kind: "step",
        title: input.step.title,
        agentId: adapter.id,
        providerId: adapter.providerId,
        summary: completion,
        stepId: input.step.id,
      }).catch(() => undefined);
    });
  }

  private async executeSubagents(input: { run: Run; task: Task; step: PlanStep; agents: AgentRegistry; policyDecision: PolicyDecision; policyOverride?: boolean }): Promise<void> {
    const orders = input.step.subagents ?? [];
    let outstanding = orders.filter((order) => !this.workOrderHasCompletedEvidence(input.run.id, order.id));

    while (outstanding.length > 0) {
      const ready = outstanding.filter((order) => this.dependenciesAreComplete(input.run.id, order));
      if (ready.length === 0) {
        throw new Error(`Subagent work orders for step ${input.step.id} cannot make progress; check dependencies.`);
      }
      // Read-only waves share the workspace view. A pure wave of reversible
      // writes uses each order's own scopes so disjoint files run concurrently.
      // Mixed read/write waves and external or irreversible waves serialize
      // through the whole-workspace lease to avoid reading a partially written
      // tree or overlapping side effects.
      // 只读波次共享工作区视图。纯可逆写入波次使用每个工作单自己的 Scope，让互不重叠文件并发。
      // 读写混合波次以及外部或不可逆波次通过整工作区租约串行，避免读到半成品或重叠副作用。
      const readOnlyWave = ready.every((order) => order.risk === "read_only");
      const forceExclusiveWorkspace = !readOnlyWave && ready.some((order) => order.risk !== "reversible_write");
      // Wait for the whole wave even when one work order fails, so sibling
      // executions cannot keep writing after the run has been marked failed.
      // 即使一个工作单失败也等待整波结束，避免同级执行在 Run 标记失败后继续写入。
      const settled = await Promise.allSettled(
        ready.map((order) => this.dispatchSubagent({ ...input, workOrder: order, readOnlyWave, forceExclusiveWorkspace })),
      );
      const failure = settled.find((result): result is PromiseRejectedResult => result.status === "rejected");
      if (failure !== undefined) throw failure.reason;
      outstanding = orders.filter((order) => !this.workOrderHasCompletedEvidence(input.run.id, order.id));
    }
  }

  private dependenciesAreComplete(runId: string, order: SubagentWorkOrder): boolean {
    return (order.dependsOn ?? []).every((dependencyId) => this.workOrderHasCompletedEvidence(runId, dependencyId));
  }

  private async dispatchSubagent(input: { run: Run; task: Task; step: PlanStep; workOrder: SubagentWorkOrder; agents: AgentRegistry; policyDecision: PolicyDecision; policyOverride?: boolean; readOnlyWave?: boolean; forceExclusiveWorkspace?: boolean }): Promise<void> {
    // Write scopes are leased before capacity slots, so queued conflicting
    // writers do not hold slots and disjoint scopes can run together.
    // 写入 Scope 在容量槽位之前租用，使冲突写者排队时不占槽位，互不重叠范围可以同时运行。
    const workspace = input.step.sourceWorkspace ?? this.#workspacePath;
    const runWithCapacity = () => this.withCapacity(input.run.id, () => this.dispatchSubagentUnlocked(input));
    if (workspace === undefined || input.readOnlyWave === true) {
      return await runWithCapacity();
    }
    const lockFile = writeScopeLockFile(this.#workspaceLockFile, workspace);
    const resources = input.forceExclusiveWorkspace === true
      ? ["*"]
      : this.writeResources(input.step, input.workOrder);
    const release = lockFile === undefined
      ? undefined
      : await writeScopeLock.acquire(lockFile, resources, { signal: this.#executionGuards.get(input.run.id)?.signal });
    try {
      return await runWithCapacity();
    } finally {
      if (release !== undefined) await release().catch(() => undefined);
    }
  }

  private writeResources(step: PlanStep, order: SubagentWorkOrder): string[] {
    const scopes = order.scopes ?? step.scopes ?? [];
    const writes = scopes.filter((scope) => scope.access !== "read");
    if (writes.length === 0 || writes.some((scope) => scope.domain !== "files")) return ["*"];
    return writes.map((scope) => scope.resource);
  }

  /** Take one worker capacity slot for an execution and release it afterwards. 为一次执行取得一个 Worker 容量槽位，结束后释放。 */
  private async withCapacity<T>(runId: string, operation: () => Promise<T>): Promise<T> {
    const release = await this.#capacityGate.acquire(this.#executionGuards.get(runId)?.signal);
    try {
      return await operation();
    } finally {
      release();
    }
  }

  private async dispatchSubagentUnlocked(input: { run: Run; task: Task; step: PlanStep; workOrder: SubagentWorkOrder; agents: AgentRegistry; policyDecision: PolicyDecision; policyOverride?: boolean }): Promise<void> {
    const existing = this.#state.subagents[subagentKey(input.run.id, input.workOrder.id)];
    if (existing?.status === "completed") {
      const contract = await this.ensureWorkOrderVerified(input, existing.agentId);
      if (contract.status === "passed") return;
      if (contract.status === "review") throw new SubagentReviewRequired(contract.verification);
      throw new Error(`Subagent ${input.workOrder.id} did not satisfy its artifact contract.`);
    }
    if (existing?.status === "cancelled") {
      throw new Error(`Subagent ${input.workOrder.id} was cancelled.`);
    }

    // A fresh work order may be routed by capability. Once started, the
    // concrete adapter identity is pinned so replay cannot silently move the
    // persisted provider session to another configured worker.
    // 新 WorkOrder 可以按能力路由；一旦启动，具体 Adapter 身份会被固定，避免重放时
    // 悄悄把已持久化的 Provider Session 换到另一个 Worker。
    let adapter = await new CapabilityDispatcher(input.agents).select(
      existing === undefined
        ? input.workOrder
        : { ...input.workOrder, agentId: existing.agentId },
    );
    if (existing?.providerId !== undefined && existing.providerId !== adapter.providerId) {
      throw new Error(
        `Work order ${input.workOrder.id} started with provider ${existing.providerId} and cannot resume with ${adapter.providerId}.`,
      );
    }
    const memoryContext = await this.compileMemoryContext({
      run: input.run,
      task: input.task,
      step: input.step,
      workOrder: input.workOrder,
    });
    const dependencyFindings = (input.workOrder.dependsOn ?? [])
      .map((dependencyId) => this.#state.subagents[subagentKey(input.run.id, dependencyId)])
      .filter((item): item is SubagentRun => item !== undefined && item.status === "completed" && typeof item.summary === "string" && item.summary.length > 0)
      .map((item) => ({ workOrderId: item.workOrderId, title: item.title, summary: item.summary! }));
    const connectorActionPort = this.connectorActionPort({
      run: input.run,
      step: input.step,
      workOrder: input.workOrder,
    });
    const assignment: ExecutionAssignment = {
      run: input.run,
      task: input.task,
      step: input.step,
      executor: { agentId: adapter.id, providerId: adapter.providerId },
      workOrder: input.workOrder,
      ...this.sourceAssignment(input),
      dependencyEvidence: this.dependencyEvidence(input.run.id, input.workOrder),
      ...(dependencyFindings.length === 0 ? {} : { dependencyFindings }),
      ...(memoryContext === undefined ? {} : { memoryContext }),
      failureCatalog: this.#failureCatalog,
      ...(input.policyDecision.unrestrictedDomains === undefined || input.policyDecision.unrestrictedDomains.length === 0
        ? {}
        : { unrestrictedDomains: input.policyDecision.unrestrictedDomains }),
      ...(input.policyDecision.workspaceWriteAllowed === true ? { workspaceWriteAllowed: true } : {}),
      ...(input.policyOverride === true ? { policyOverride: true } : {}),
      ...(connectorActionPort === undefined ? {} : { connectorActionPort }),
    };
    let adapterCapabilities = await adapter.capabilities();
    let allowedEvidenceKinds = evidenceAuthorization(adapterCapabilities);
    let retrySafe = adapterCapabilities.retrySafeAfterInterruption === true;
    const triedAdapterIds = new Set<string>();
    const failureReports: FailureReport[] = [];

    const previousAttempt = existing?.attempt ?? 1;
    let attempt = existing === undefined
      ? 1
      : existing.status === "running"
        ? previousAttempt
        : previousAttempt + 1;
    let sessionId = existing?.sessionId;
    let lastError: unknown;

    // A running/failed record after a process restart is not permission to
    // blindly rerun. First arbitrate the Workspace side effects against the
    // durable pre-dispatch checkpoint.
    // 进程重启后留下的 running/failed 记录不能直接变成盲目重跑许可；先用持久的派发前
    // 检查点裁决 Workspace 副作用。
    if (existing !== undefined && (existing.status === "running" || existing.status === "failed")) {
      if (existing.retrySafeAfterInterruption !== true || !retrySafe) {
        throw new Error(`Subagent ${input.workOrder.id} was interrupted without a replay-safety guarantee; inspect possible side effects.`);
      }
      const recovery = await this.assessWorkspaceRecovery(input, existing, undefined, allowedEvidenceKinds);
      if (recovery !== undefined) {
        await this.recordRecoveryDecision(input, recovery);
        if (recovery.decision === "blocked") {
          const failure = this.recoveryFailure(input, adapter, recovery);
          await this.recordSubagentFailure(input, adapter, failure);
          throw failure;
        }
        if (recovery.decision === "reconciled") {
          await this.reconcileWorkspaceRecovery(input, adapter, recovery);
          return;
        }
      }
    }

    return this.withExecutionWorkspace(input.step, input.workOrder.risk, `${input.run.id}-${input.workOrder.id}`, async (workspace) => {
      Object.assign(assignment, this.assignmentWorkspaceFields(workspace));
      const workspaceHandoff = await this.workspaceHandoffFor(input.step.sourceWorkspace ?? this.#workspacePath, new Set([
        input.workOrder.id,
        ...(input.workOrder.dependsOn ?? []),
      ]));
      if (workspaceHandoff !== undefined) assignment.workspaceHandoff = workspaceHandoff;
      while (attempt <= input.workOrder.budget.maxAttempts) {
      if (existing === undefined && attempt === 1) {
        const startedAt = new Date().toISOString();
        const workspaceCheckpoint = await this.saveWorkspaceCheckpoint(input, attempt, workspace.path);
        const subagent: SubagentRun = {
          id: randomUUID(),
          runId: input.run.id,
          stepId: input.step.id,
          workOrderId: input.workOrder.id,
          agentId: adapter.id,
          providerId: adapter.providerId,
          role: input.workOrder.role,
          title: input.workOrder.title,
          status: "running",
          ...(workspaceCheckpoint === undefined ? {} : { workspaceCheckpoint }),
          ...(workspace.path === undefined ? {} : { workspacePath: workspace.path }),
          retrySafeAfterInterruption: retrySafe,
          attempt,
          startedAt,
          updatedAt: startedAt,
        };
        await this.record({
          type: "subagent.dispatched",
          taskId: input.task.id,
          runId: input.run.id,
          payload: {
            ...subagent,
            authorizedEvidenceKinds: [...allowedEvidenceKinds],
            ...(connectorActionPort === undefined
              ? {}
              : { trustedReceiptProducers: trustedReceiptProducers(connectorActionPort) }),
            memoryItemIds: memoryContext?.items.map((item) => item.id) ?? [],
            ...isolationAudit(workspace),
          },
        });
      } else {
        await this.record({
          type: "subagent.resumed",
          taskId: input.task.id,
          runId: input.run.id,
          payload: {
            workOrderId: input.workOrder.id,
            sessionId,
            adapterId: adapter.id,
            attempt,
            retrySafeAfterInterruption: retrySafe,
            ...(connectorActionPort === undefined
              ? {}
              : { trustedReceiptProducers: trustedReceiptProducers(connectorActionPort) }),
          },
        });
      }

      try {
        const stream = sessionId !== undefined && adapter.resume !== undefined
          ? { execute: () => adapter.resume!(sessionId!, assignment), cancel: adapter.cancel?.bind(adapter) }
          : adapter;
        const completion = await this.consumeExecutionEvents(stream, assignment, allowedEvidenceKinds);
        if (completion === undefined) {
          throw new Error("Subagent ended without an explicit completion event.");
        }
        if (!this.workOrderHasEvidence(input.run.id, input.workOrder.id)) {
          throw new Error("Subagent completed without producing evidence.");
        }
        await this.record({
          type: "subagent.completed",
          taskId: input.task.id,
          runId: input.run.id,
          payload: { workOrderId: input.workOrder.id, summary: redactAuditText(completion) },
        });
        const contract = await this.ensureWorkOrderVerified(input, adapter.id, completion);
        if (contract.status === "review") throw new SubagentReviewRequired(contract.verification);
        if (contract.status === "failed") {
          throw new Error(`Subagent ${input.workOrder.id} did not satisfy its artifact contract.`);
        }
        await this.settleIsolatedWorkspace({
          workspace,
          run: input.run,
          task: input.task,
          step: input.step,
          workOrder: input.workOrder,
        });
        // A handoff write failure must not turn a verified completion into a retry.
        // 交接写入失败不得把一次已验证的完成变成重试。
        await this.recordWorkspaceHandoff({
          workspacePath: input.step.sourceWorkspace ?? this.#workspacePath,
          run: input.run,
          task: input.task,
          executionId: input.workOrder.id,
          kind: "work-order",
          title: input.workOrder.title,
          role: input.workOrder.role,
          agentId: adapter.id,
          providerId: adapter.providerId,
          summary: completion,
          stepId: input.step.id,
          workOrderId: input.workOrder.id,
        }).catch(() => undefined);
        return;
      } catch (error: unknown) {
        lastError = error;
        const message = redactAuditText(
          error instanceof Error ? error.message : "Unknown subagent failure.",
        );
        const report = error instanceof WorkerFailure ? error.report : undefined;
        if (!retrySafe) {
          await this.recordSubagentFailure(input, adapter, error, message, report);
          throw error;
        }
        const recovery = await this.assessWorkspaceRecovery(input, existing, report, allowedEvidenceKinds);
        if (recovery !== undefined) {
          await this.recordRecoveryDecision(input, recovery);
          if (recovery.decision === "reconciled") {
            await this.reconcileWorkspaceRecovery(input, adapter, recovery);
            await this.settleIsolatedWorkspace({
              workspace,
              run: input.run,
              task: input.task,
              step: input.step,
              workOrder: input.workOrder,
            });
            return;
          }
          if (recovery.decision === "blocked") {
            const failure = this.recoveryFailure(input, adapter, recovery);
            await this.recordSubagentFailure(input, adapter, failure);
            throw failure;
          }
        }
        if (report !== undefined) failureReports.push(report);
        await this.recordSubagentFailure(input, adapter, error, message, report);

        // Two independent agents failing the same way is evidence about the
        // task, not about the agents. Spending another attempt would only
        // reproduce the same wall, so the obstacle goes to the owner instead.
        // 两个独立 Agent 以相同方式失败，这是关于任务的证据而不是关于 Agent 的。
        // 再花一次尝试只会撞上同一堵墙，因此把障碍交给所有者。
        const corroboration = corroborateFailures(failureReports, this.#failureCatalog);
        if (corroboration.corroborated) {
          await this.record({
            type: "subagent.failed",
            taskId: input.task.id,
            runId: input.run.id,
            payload: {
              workOrderId: input.workOrder.id,
              message: redactAuditText(corroboration.summary),
              corroboration: { ...corroboration, providers: failureReports.map((item) => item.providerId) },
            },
          });
          throw new WorkerFailure(corroboration.summary, report);
        }

        if (attempt >= input.workOrder.budget.maxAttempts) throw error;

        // Retry on a different provider: repeating the same black box rarely
        // produces a different outcome, and a second opinion is what makes
        // corroboration possible at all.
        // 换一个 Provider 重试：重复同一个黑盒很少产生不同结果，而第二个意见正是
        // 交叉印证得以成立的前提。
        triedAdapterIds.add(adapter.id);
        const alternative = await this.selectAlternativeAdapter(input, triedAdapterIds);
        if (alternative !== undefined) {
          adapter = alternative;
          adapterCapabilities = await adapter.capabilities();
          allowedEvidenceKinds = evidenceAuthorization(adapterCapabilities);
          retrySafe = adapterCapabilities.retrySafeAfterInterruption === true;
          sessionId = undefined;
        } else {
          sessionId = this.#state.subagents[subagentKey(input.run.id, input.workOrder.id)]?.sessionId;
        }
        attempt += 1;
      }
    }
    throw lastError instanceof Error ? lastError : new Error("Subagent exhausted its attempt budget.");
    });
  }

  /**
   * External/irreversible work gets a tree that is not the owner's. Reversible
   * work keeps the live project so the owner can keep the files.
   * 外部/不可逆工作拿到的不是所有者那棵树。可逆工作仍用活项目，所有者才能留下文件。
   */
  private async withExecutionWorkspace<T>(
    step: PlanStep,
    risk: RiskClass,
    key: string,
    run: (workspace: ExecutionWorkspace) => Promise<T>,
  ): Promise<T> {
    if (step.sourceWorkspace !== undefined) {
      if (canonicalPath(step.sourceWorkspace) !== step.sourceWorkspace || isForbiddenPath(step.sourceWorkspace)) {
        throw new Error("The source workspace no longer resolves to the approved directory.");
      }
      return run({ path: step.sourceWorkspace });
    }
    if (this.#workspacePath === undefined || !requiresIsolatedWorkspace(risk)) {
      return run({ path: this.#workspacePath });
    }
    const isolation = await prepareIsolatedWorkspace({
      ownerPath: this.#workspacePath,
      sandboxRoot: this.#isolatedWorkspaceRoot,
      key,
    });
    const workspace: ExecutionWorkspace = { path: isolation.path, isolation, retainSandbox: false };
    try {
      return await run(workspace);
    } finally {
      // Leftover or conflicting writes stay on disk so the owner can inspect them.
      // 未拷回或冲突的写入留在磁盘上，所有者才能查看。
      if (workspace.retainSandbox !== true) await isolation.dispose();
    }
  }

  /**
   * Offers named artifacts back to the live tree, then journals where to look.
   * Unnamed writes are never merged: isolation would otherwise be theater.
   * 把点名产物交回活树，并记入 Journal 供查看。未点名的写入绝不合并：否则隔离只是演戏。
   */
  private async settleIsolatedWorkspace(input: {
    workspace: ExecutionWorkspace;
    run: Run;
    task: Task;
    step: PlanStep;
    workOrder?: SubagentWorkOrder;
  }): Promise<void> {
    const isolation = input.workspace.isolation;
    if (isolation === undefined || this.#workspacePath === undefined) return;

    const namedFiles = namedFilesForIsolation(input.step, input.workOrder);
    let result;
    try {
      result = await applyIsolatedArtifacts({
        isolatedPath: isolation.path,
        ownerPath: this.#workspacePath,
        namedFiles,
      });
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : "isolated apply failed";
      result = {
        copied: [],
        skipped: [{ path: ".", reason }],
        leftover: [],
        sandboxRetained: true,
        isolatedPath: isolation.path,
        ownerPath: this.#workspacePath,
      };
    }

    input.workspace.retainSandbox = result.sandboxRetained;
    await this.record({
      type: "workspace.isolation.applied",
      taskId: input.task.id,
      runId: input.run.id,
      payload: {
        stepId: input.step.id,
        ...(input.workOrder === undefined ? {} : { workOrderId: input.workOrder.id }),
        kind: isolation.kind,
        isolatedPath: result.isolatedPath,
        ownerPath: result.ownerPath,
        copied: result.copied,
        skipped: result.skipped,
        leftover: result.leftover,
        sandboxRetained: result.sandboxRetained,
        summary: summarizeIsolatedApply(result),
      },
    });
  }

  private assignmentWorkspaceFields(workspace: { path?: string; isolation?: IsolatedWorkspace }): Pick<ExecutionAssignment, "workspacePath" | "workspaceIsolation" | "workspaceWritable"> {
    return {
      ...(workspace.path === undefined ? {} : { workspacePath: workspace.path }),
      ...(this.#workspaceWritable && workspace.isolation === undefined ? { workspaceWritable: true as const } : {}),
      ...(workspace.isolation === undefined
        ? {}
        : { workspaceIsolation: { kind: workspace.isolation.kind, ownerPath: workspace.isolation.ownerPath } }),
    };
  }

  private async saveWorkspaceCheckpoint(
    input: { run: Run; workOrder: SubagentWorkOrder },
    attempt: number,
    workspaceRoot = this.#workspacePath,
  ): Promise<string | undefined> {
    if (workspaceRoot === undefined || this.#workspaceCheckpoints === undefined) return undefined;
    const snapshot = await snapshotWorkspace(workspaceRoot);
    return this.#workspaceCheckpoints.save(
      `${input.run.id}/${input.workOrder.id}/attempt-${attempt}`,
      snapshot,
    );
  }

  /**
   * Compares the interrupted Workspace with the durable baseline. A missing
   * baseline is a safety block, never an invitation to rerun blindly.
   * 比较中断后的 Workspace 与持久基线。缺少基线时必须安全阻塞，绝不能变成盲目重跑。
   */
  private async assessWorkspaceRecovery(
    input: { run: Run; step: PlanStep; workOrder: SubagentWorkOrder },
    existing: SubagentRun | undefined,
    report: FailureReport | undefined,
    allowedEvidenceKinds: ReadonlySet<Evidence["kind"]>,
  ): Promise<WorkspaceRecoveryAssessment | undefined> {
    const reportedChanges = report?.workspaceChanges;
    const workspace = input.step.sourceWorkspace ?? this.#workspacePath;
    let changes: WorkspaceChange[];
    let checkpointLocator = existing?.workspaceCheckpoint;

    if (reportedChanges !== undefined) {
      changes = [...reportedChanges];
    } else {
      if (workspace === undefined || this.#workspaceCheckpoints === undefined) return undefined;
      const current = existing ?? this.#state.subagents[subagentKey(input.run.id, input.workOrder.id)];
      checkpointLocator = current?.workspaceCheckpoint;
      if (checkpointLocator === undefined) {
        return {
          decision: "blocked",
          category: "recovery_blocked",
          reason: "The interrupted WorkOrder has no durable Workspace checkpoint.",
          changes: [],
        };
      }
      let before;
      try {
        before = await this.#workspaceCheckpoints.load(checkpointLocator);
      } catch (error: unknown) {
        return {
          decision: "blocked",
          category: "recovery_blocked",
          reason: `The Workspace checkpoint could not be read: ${error instanceof Error ? error.message : "invalid checkpoint"}.`,
          changes: [],
          checkpoint: checkpointLocator,
        };
      }
      if (before === undefined) {
        return {
          decision: "blocked",
          category: "recovery_blocked",
          reason: `The Workspace checkpoint ${checkpointLocator} is missing.`,
          changes: [],
          checkpoint: checkpointLocator,
        };
      }
      if (before.root !== undefined && before.root !== workspace) {
        return {
          decision: "blocked",
          category: "recovery_blocked",
          reason: `The Workspace checkpoint belongs to ${before.root}, not ${workspace}.`,
          changes: [],
          checkpoint: checkpointLocator,
        };
      }
      changes = diffWorkspace(before, await snapshotWorkspace(workspace));
    }

    const checkpoint = checkpointLocator === undefined ? {} : { checkpoint: checkpointLocator };
    if (changes.length === 0) {
      return {
        decision: "rerun",
        category: "recovery_blocked",
        reason: "The interrupted Workspace has no observed changes; a fresh session may rerun it.",
        changes,
        ...checkpoint,
      };
    }

    const changeSummary = changes.map((change) => `${change.change}:${change.path}`).join(", ");
    if (input.workOrder.risk === "read_only") {
      return {
        decision: "blocked",
        category: "unexpected_side_effect",
        reason: `A read-only WorkOrder changed the Workspace: ${changeSummary}.`,
        changes,
        ...checkpoint,
      };
    }

    const requiredArtifacts = input.workOrder.expectedArtifacts.filter((artifact) => artifact.required);
    const canObserveArtifacts = allowedEvidenceKinds.has("artifact")
      && requiredArtifacts.every((artifact) => artifact.kind === "artifact")
      && artifactChanges(changes).length >= requiredArtifacts.length;
    if (canObserveArtifacts) {
      return {
        decision: "reconciled",
        category: "partial_side_effect",
        reason: `Recovery observed enough durable artifacts to avoid repeating the WorkOrder: ${changeSummary}.`,
        changes,
        ...checkpoint,
      };
    }

    // Reversible work may be rolled back to the pre-dispatch copies when they
    // exist. External and irreversible steps must not be rerun after a restore:
    // that would duplicate a side effect the Kernel cannot see.
    // 可逆工作在派发前副本还在时可以滚回去。外部与不可逆步骤不得在还原后再跑：
    // 那会复制 Kernel 看不见的副作用。
    if (
      input.workOrder.risk === "reversible_write"
      && checkpointLocator !== undefined
      && workspace !== undefined
      && this.#workspaceCheckpoints !== undefined
    ) {
      const restored = await this.#workspaceCheckpoints.restore(checkpointLocator, workspace);
      if (restored !== undefined && restored.restored.length > 0) {
        return {
          decision: "rerun",
          category: "recovery_blocked",
          reason: `Restored ${restored.restored.length} file(s) from the pre-dispatch checkpoint; a fresh session may rerun it.`,
          changes,
          ...checkpoint,
        };
      }
    }

    if (changes.some((change) => change.change === "deleted")) {
      return {
        decision: "blocked",
        category: "partial_side_effect",
        reason: `Recovery found deleted files and cannot safely rerun: ${changeSummary}.`,
        changes,
        ...checkpoint,
      };
    }

    return {
      decision: "blocked",
      category: "partial_side_effect",
      reason: `Recovery found Workspace changes but not a complete artifact contract: ${changeSummary}.`,
      changes,
      ...checkpoint,
    };
  }

  private async recordRecoveryDecision(
    input: { task: Task; run: Run; step: PlanStep; workOrder: SubagentWorkOrder },
    assessment: WorkspaceRecoveryAssessment,
  ): Promise<void> {
    await this.record({
      type: "subagent.recovery_decided",
      taskId: input.task.id,
      runId: input.run.id,
      payload: {
        workOrderId: input.workOrder.id,
        stepId: input.step.id,
        decision: assessment.decision,
        category: assessment.category,
        reason: redactAuditText(assessment.reason),
        checkpoint: assessment.checkpoint,
        changes: assessment.changes,
      },
    });
  }

  private recoveryFailure(
    input: { workOrder: SubagentWorkOrder },
    adapter: RuntimeAdapter,
    assessment: WorkspaceRecoveryAssessment,
  ): WorkerFailure {
    const report: FailureReport = {
      providerId: adapter.providerId,
      agentId: adapter.id,
      category: assessment.category,
      signature: failureSignature(assessment.reason),
      detail: redactAuditText(assessment.reason),
      ...(assessment.changes.length === 0 ? {} : { workspaceChanges: assessment.changes }),
    };
    return new WorkerFailure(`Recovery for ${input.workOrder.id} was blocked: ${assessment.reason}`, report);
  }


  private async recordSubagentFailure(
    input: { task: Task; run: Run; workOrder: SubagentWorkOrder },
    adapter: RuntimeAdapter,
    error: unknown,
    message?: string,
    report?: FailureReport,
  ): Promise<void> {
    const resolvedMessage = message
      ?? (error instanceof Error ? redactAuditText(error.message) : "Unknown subagent failure.");
    const resolvedReport = report ?? (error instanceof WorkerFailure ? error.report : undefined);
    await this.record({
      type: "subagent.failed",
      taskId: input.task.id,
      runId: input.run.id,
      payload: {
        workOrderId: input.workOrder.id,
        adapterId: adapter.id,
        providerId: adapter.providerId,
        message: resolvedMessage,
        report: resolvedReport,
      },
    });
  }

  private async reconcileWorkspaceRecovery(
    input: { task: Task; run: Run; step: PlanStep; workOrder: SubagentWorkOrder },
    adapter: RuntimeAdapter,
    assessment: WorkspaceRecoveryAssessment,
  ): Promise<void> {
    const producedBy = adapter.id;
    for (const change of artifactChanges(assessment.changes)) {
      const evidence: Evidence = {
        id: randomUUID(),
        runId: input.run.id,
        stepId: input.step.id,
        workOrderId: input.workOrder.id,
        producedBy,
        kind: "artifact",
        summary: `Observed durable artifact during recovery: ${change.path}`,
        locator: change.path,
        createdAt: new Date().toISOString(),
      };
      await this.record({ type: "evidence.recorded", taskId: input.task.id, runId: input.run.id, payload: evidence });
    }
    await this.record({
      type: "subagent.completed",
      taskId: input.task.id,
      runId: input.run.id,
      payload: { workOrderId: input.workOrder.id, summary: "Reconciled observed Workspace artifacts after an interrupted black-box session." },
    });
    const contract = await this.ensureWorkOrderVerified(input, producedBy);
    if (contract.status === "review") throw new SubagentReviewRequired(contract.verification);
    if (contract.status === "failed") {
      const failure = this.recoveryFailure(input, adapter, {
        ...assessment,
        decision: "blocked",
        category: "recovery_blocked",
        reason: "Observed Workspace artifacts still failed the WorkOrder contract.",
      });
      throw failure;
    }
  }

  /**
   * Compiles the scoped memory packet for one assignment and journals exactly
   * which memories reached which worker. Memory is never handed over wholesale:
   * the objective is the query, the store applies the owner's recall switch and
   * per-task cap, and nothing reaches a worker without a memory.recalled event
   * to audit it against.
   * 为一次派发编译有作用域的记忆包，并把"哪些记忆到了哪个 Worker"记入 Journal。
   * 记忆绝不整体移交：以目标为查询、由 Store 施加所有者的召回开关与每任务上限，
   * 且没有 memory.recalled 事件可供对照的记忆不会到达任何 Worker。
   */
  private async compileMemoryContext(input: {
    run: Run;
    task: Task;
    step: PlanStep;
    workOrder?: SubagentWorkOrder;
  }): Promise<MemoryContextPacket | undefined> {
    if (this.#memorySource === undefined) return undefined;
    const query = input.workOrder?.objective ?? input.step.instructions;
    const matches = await this.#memorySource.recall(query, input.run.id);
    if (matches.length === 0) return undefined;

    await this.record({
      type: "memory.recalled",
      taskId: input.task.id,
      runId: input.run.id,
      payload: {
        query,
        scope: { stepId: input.step.id, workOrderId: input.workOrder?.id },
        memories: matches.map((match) => ({
          id: match.memory.id,
          summary: match.memory.summary,
          score: match.score,
          matchedTerms: match.matchedTerms,
        })),
      },
    });
    return {
      items: matches.map((match) => ({ id: match.memory.id, summary: match.memory.summary })),
      selectedBy: { query },
    };
  }

  /**
   * Finds a capable executor that has not already failed this work order.
   * Provider diversity is the point: a second opinion either succeeds or
   * corroborates that the obstacle is in the task itself.
   * 找出尚未在该 WorkOrder 上失败过、且能力匹配的执行者。Provider 多样性正是要点：
   * 第二个意见要么成功，要么印证障碍在任务本身。
   */
  private async selectAlternativeAdapter(
    input: { workOrder: SubagentWorkOrder; agents: AgentRegistry },
    tried: ReadonlySet<string>,
  ): Promise<RuntimeAdapter | undefined> {
    for (const candidate of input.agents.list()) {
      if (tried.has(candidate.id)) continue;
      const capabilities = await candidate.capabilities();
      if (input.workOrder.requiredCapabilities.every((capability) => capabilities.work.includes(capability))) {
        return candidate;
      }
    }
    return undefined;
  }

  private dependencyEvidence(runId: string, order: SubagentWorkOrder): Evidence[] {
    const dependencyIds = new Set(order.dependsOn ?? []);
    return (this.#state.evidenceByRun[runId] ?? []).filter((item) => (
      item.workOrderId !== undefined && dependencyIds.has(item.workOrderId)
    ));
  }

  private async workspaceHandoffFor(
    workspacePath: string | undefined,
    excludeIds: ReadonlySet<string>,
  ): Promise<ExecutionAssignment["workspaceHandoff"]> {
    if (this.#handoffDirectory === undefined || workspacePath === undefined) return undefined;
    let entries;
    try {
      entries = await readWorkspaceHandoff(this.#handoffDirectory, workspacePath, { limit: 8 });
    } catch {
      return undefined;
    }
    const kept = entries.filter((entry) => !excludeIds.has(entry.executionId));
    if (kept.length === 0) return undefined;
    return kept.map((entry) => ({
      executionId: entry.executionId,
      kind: entry.kind,
      title: entry.title,
      summary: entry.summary,
      ...(entry.changedFiles.length === 0 ? {} : { changedFiles: entry.changedFiles }),
      agentId: entry.agentId,
      at: entry.at,
    }));
  }

  private async recordWorkspaceHandoff(input: {
    workspacePath: string | undefined;
    run: Run;
    task: Task;
    executionId: string;
    kind: "step" | "work-order";
    title: string;
    role?: string;
    agentId: string;
    providerId: string;
    summary: string;
    stepId: string;
    workOrderId?: string;
  }): Promise<void> {
    if (this.#handoffDirectory === undefined || input.workspacePath === undefined) return;
    const evidence = (this.#state.evidenceByRun[input.run.id] ?? []).filter((item) => (
      input.workOrderId === undefined
        ? item.stepId === input.stepId && item.workOrderId === undefined
        : item.workOrderId === input.workOrderId
    ));
    await appendWorkspaceHandoff({
      handoffDirectory: this.#handoffDirectory,
      workspacePath: input.workspacePath,
      runId: input.run.id,
      taskId: input.task.id,
      executionId: input.executionId,
      kind: input.kind,
      title: input.title,
      ...(input.role === undefined ? {} : { role: input.role }),
      agentId: input.agentId,
      providerId: input.providerId,
      summary: input.summary,
      evidence,
    });
  }

  private async ensureWorkOrderVerified(
    input: { run: Run; task: Task; step: PlanStep; workOrder: SubagentWorkOrder },
    producedBy: string,
    completionSummary?: string,
  ): Promise<{ status: "passed" | "review" | "failed"; verification: SubagentVerificationResult }> {
    const key = subagentKey(input.run.id, input.workOrder.id);
    const existing = this.#state.subagentVerificationByKey[key];
    if (existing?.passed === true) return { status: "passed", verification: existing };
    if (existing?.needsReview === true) return { status: "review", verification: existing };

    const evidence = (this.#state.evidenceByRun[input.run.id] ?? []).filter(
      (item) => item.workOrderId === input.workOrder.id,
    );
    const missing: ArtifactContract[] = [];
    const usedEvidenceIds = new Set<string>();
    for (const artifact of input.workOrder.expectedArtifacts.filter((item) => item.required)) {
      const match = evidence.find((item) => (
        !usedEvidenceIds.has(item.id)
        && item.kind === artifact.kind
        && (!artifact.locatorRequired || (item.locator !== undefined && item.locator.length > 0))
      ));
      if (match === undefined) {
        missing.push(artifact);
      } else {
        usedEvidenceIds.add(match.id);
      }
    }
    const base = {
      id: randomUUID(),
      runId: input.run.id,
      stepId: input.step.id,
      workOrderId: input.workOrder.id,
      checkedEvidenceIds: evidence.map((item) => item.id),
      createdAt: new Date().toISOString(),
    };
    const save = async (verification: SubagentVerificationResult): Promise<SubagentVerificationResult> => {
      await this.record({
        type: "subagent.verified",
        taskId: input.task.id,
        runId: input.run.id,
        payload: verification,
      });
      return verification;
    };

    // The literal contract is satisfied. 字面合同已满足。
    if (missing.length === 0) {
      const verification = await save({
        ...base,
        passed: evidence.length > 0,
        summary: evidence.length > 0
          ? `${producedBy} supplied the required evidence contract.`
          : "The subagent supplied no evidence.",
      });
      return { status: verification.passed ? "passed" : "failed", verification };
    }
    // No evidence at all is still a hard failure: there is no answer to review.
    // 完全没有证据仍是硬失败：没有可复核的回答。
    if (evidence.length === 0) {
      const verification = await save({
        ...base,
        passed: false,
        summary: `The subagent supplied no evidence; missing: ${missing.map((item) => item.id).join(", ")}.`,
      });
      return { status: "failed", verification };
    }

    const criteria = missing.map((item) => item.description ?? item.id);
    const judgeInput: ArtifactJudgeInput = {
      objective: input.workOrder.objective,
      title: input.workOrder.title,
      missing: missing.map((item) => ({
        id: item.id,
        kind: item.kind,
        description: item.description,
      })),
      evidence: evidence.slice(-8).map((item) => ({
        kind: item.kind,
        summary: item.summary,
        ...(item.locator === undefined ? {} : { locator: item.locator }),
      })),
      ...(completionSummary === undefined ? {} : { completion: completionSummary }),
    };
    const verdict: ArtifactJudgeResult = this.#artifactJudge === undefined
      ? { decision: "review", reason: "No artifact judge is configured.", unavailable: true }
      : await this.#artifactJudge(judgeInput);
    // One event per consultation, whatever came back: the eval must see that the
    // judge was asked even when it accepted, and an unreachable judge must be
    // recorded as unreachable rather than leave no trace.
    // 每次询问一个事件，无论结果如何：即使裁判接受了，评估也必须看到它被问过；
    // 不可达的裁判要记成不可达，而不是不留痕迹。
    await this.record({
      type: "verification.judged",
      taskId: input.task.id,
      runId: input.run.id,
      payload: {
        decision: verdict.decision,
        reason: verdict.reason,
        unavailable: verdict.unavailable === true,
        inputDigest: judgeInputDigest(judgeInput),
      },
    });
    if (verdict.decision === "accept") {
      const verification = await save({
        ...base,
        passed: true,
        judgedBy: "model",
        judgeReason: verdict.reason,
        deviatedArtifacts: missing.map((item) => item.id),
        summary: `The artifact judge accepted the evidence in place of: ${criteria.join(", ")}.`,
      });
      return { status: "passed", verification };
    }
    const verification = await save({
      ...base,
      passed: false,
      needsReview: true,
      unverifiedCriteria: criteria,
      judgeReason: verdict.reason,
      ...(verdict.unavailable === true ? {} : { judgedBy: "model" as const }),
      summary: `The worker's answer is available, but the promised artifact is missing: ${criteria.join(", ")}. The owner decides.`,
    });
    return { status: "review", verification };
  }

  private async consumeExecutionEvents(
    adapter: { execute(input: ExecutionAssignment): AsyncIterable<ExecutionEvent>; cancel?(sessionId: string): Promise<void> },
    input: ExecutionAssignment,
    allowedEvidenceKinds: ReadonlySet<Evidence["kind"]>,
  ): Promise<string | undefined> {
    let completion: string | undefined;
    let sessionId: string | undefined;
    // Counts belong to this attempt: a retry opens a new stream with its own
    // budget, and concurrent subagent attempts need independent counters.
    // 计数属于本次尝试：重试开启新的流并拥有自己的预算，并发子 Agent 也需要独立计数。
    const budget = { modelCalls: 0, toolCalls: 0 };
    const signal = this.#executionGuards.get(input.run.id)?.signal;
    const cancel = (): void => {
      if (sessionId !== undefined && adapter.cancel !== undefined) void adapter.cancel(sessionId).catch(() => undefined);
    };
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      for await (const event of adapter.execute(input)) {
        if (event.type === "session_started") {
          sessionId = event.sessionId;
          if (signal?.aborted) cancel();
        }
        if (signal?.aborted) throw new Error(`Run ${input.run.id} lost its execution claim.`);
        if (event.type === "completed") {
          completion = event.summary;
          if (event.usage !== undefined) await this.recordExecutionUsage(input, event.usage);
          continue;
        }
        this.assertWithinBudget(input, event, budget);
        await this.recordExecutionEvent(input, event, allowedEvidenceKinds);
      }
      return completion;
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  }

  /**
   * Counts what the adapter reports and stops the step at the ceiling. Counts
   * are per execution attempt, because a retry starts a new stream and its own
   * counts; the attempt ceiling is what bounds the total.
   * 统计 Adapter 报告的活动，并在到达上限时停止该步骤。计数按每次执行尝试计，因为重试开启新的流
   * 与新的计数；尝试次数上限才是约束总量的东西。
   */
  private assertWithinBudget(input: ExecutionAssignment, event: ExecutionEvent, budget: { modelCalls: number; toolCalls: number }): void {
    if (event.type === "model_call") {
      budget.modelCalls += 1;
      const ceiling = input.workOrder?.budget.maxModelCalls;
      if (ceiling !== undefined && budget.modelCalls > ceiling) {
        throw new BudgetExceeded(`Model call budget exceeded: ${budget.modelCalls} > ${ceiling}.`, "budget-model-calls");
      }
    }
    if (event.type === "tool_started") {
      budget.toolCalls += 1;
      const ceiling = input.workOrder?.budget.maxToolCalls;
      if (ceiling !== undefined && budget.toolCalls > ceiling) {
        throw new BudgetExceeded(`Tool call budget exceeded: ${budget.toolCalls} > ${ceiling}.`, "budget-tool-calls");
      }
    }
  }

  /**
   * Exact usage from an adapter that counted its own model calls. Unlike the
   * gateway's time-window inference, this is attributable to one step.
   * 来自能自行计数的 Adapter 的精确用量。与网关按时间窗口的推断不同，它可以归因到单个步骤。
   */
  private async recordExecutionUsage(input: ExecutionAssignment, usage: ModelUsage): Promise<void> {
    await this.record({
      type: "usage.recorded",
      taskId: input.task.id,
      runId: input.run.id,
      payload: {
        source: "native-worker",
        runId: input.run.id,
        stepId: input.step.id,
        ...(input.workOrder === undefined ? {} : { workOrderId: input.workOrder.id }),
        durationMs: usage.durationMs ?? 0,
        ...(usage.modelCalls === undefined ? {} : { modelCalls: usage.modelCalls }),
        ...(usage.inputTokens === undefined ? {} : { inputTokens: usage.inputTokens }),
        ...(usage.outputTokens === undefined ? {} : { outputTokens: usage.outputTokens }),
        ...(usage.totalTokens === undefined ? {} : { totalTokens: usage.totalTokens }),
        ...(usage.cachedInputTokens === undefined ? {} : { cachedInputTokens: usage.cachedInputTokens }),
        ...(usage.firstTokenMs === undefined ? {} : { firstTokenMs: usage.firstTokenMs }),
      },
    });
  }

  private async recordExecutionEvent(
    input: ExecutionAssignment,
    event: Exclude<ExecutionEvent, { type: "completed" }>,
    allowedEvidenceKinds: ReadonlySet<Evidence["kind"]>,
  ): Promise<void> {
    // A failed adapter still spent model calls; record them before the failure.
    // 失败的 Adapter 同样消耗了模型调用；在失败之前先记录用量。
    if (event.type === "failed" && event.usage !== undefined) {
      await this.recordExecutionUsage(input, event.usage);
    }
    if (event.type === "session_started") {
      await this.record({
        type: input.workOrder === undefined ? "execution.progress" : "subagent.session_started",
        taskId: input.task.id,
        runId: input.run.id,
        payload: input.workOrder === undefined
          ? { stepId: input.step.id, message: `Agent session started: ${event.sessionId}`, sessionId: event.sessionId }
          : { stepId: input.step.id, workOrderId: input.workOrder.id, sessionId: event.sessionId },
      });
      return;
    }
    if (event.type === "message_delta") {
      // Raw model streams may echo file contents or personal data. They remain
      // transient UI events; only the redacted completion/evidence is durable.
      // 原始模型流可能回显文件内容或个人数据，只能作为瞬时 UI 事件；只有脱敏后的
      // completion/evidence 才允许持久化。
      return;
    }
    if (event.type === "tool_started") {
      await this.record({
        type: "agent.tool_started",
        taskId: input.task.id,
        runId: input.run.id,
        payload: {
          stepId: input.step.id,
          workOrderId: input.workOrder?.id,
          ...event,
          inputSummary: event.inputSummary === undefined ? undefined : redactAuditText(event.inputSummary),
        },
      });
      return;
    }
    if (event.type === "tool_completed") {
      await this.record({
        type: "agent.tool_completed",
        taskId: input.task.id,
        runId: input.run.id,
        payload: { stepId: input.step.id, workOrderId: input.workOrder?.id, ...event },
      });
      return;
    }
    if (event.type === "progress") {
      await this.record({
        type: input.workOrder === undefined ? "execution.progress" : "subagent.progress",
        taskId: input.task.id,
        runId: input.run.id,
        payload: input.workOrder === undefined
          ? { stepId: input.step.id, message: redactAuditText(event.message) }
          : {
            stepId: input.step.id,
            workOrderId: input.workOrder.id,
            message: redactAuditText(event.message),
          },
      });
      return;
    }
    if (event.type === "failed") {
      // The structured report travels with the error so the retry loop can
      // compare this failure against what a different provider reported.
      // 结构化报告随错误一起传递，使重试循环能把本次失败与另一个 Provider 的报告比较。
      throw new WorkerFailure(`Agent execution failed: ${event.message}`, event.report);
    }

    if (event.type === "model_call") {
      // Counted by assertWithinBudget before this point; durable record so an
      // audit can see how much of a budget a step spent.
      // 在进入此处之前已由 assertWithinBudget 计数；持久化记录使审计能看到某步骤花掉了多少预算。
      await this.record({
        type: "execution.progress",
        taskId: input.task.id,
        runId: input.run.id,
        payload: { stepId: input.step.id, ...(input.workOrder === undefined ? {} : { workOrderId: input.workOrder.id }), message: "Model call" },
      });
      return;
    }
    // Evidence kinds are an authorization, not a claim: an adapter may only
    // record the kinds it declared, and "receipt" is never granted by default,
    // so no worker can self-certify that an external action really happened.
    // Evidence 类型是授权而非声明：Adapter 只能记录其声明过的类型，"receipt" 默认永不授予，
    // 因此任何 Worker 都无法自证外部动作确实发生。
    if (event.type !== "evidence") return;
    if (!allowedEvidenceKinds.has(event.evidence.kind)) {
      throw new Error(
        `Adapter ${input.executor.agentId} is not authorized to record "${event.evidence.kind}" evidence.`,
      );
    }
    const evidence: Evidence = {
      ...event.evidence,
      summary: redactAuditText(event.evidence.summary),
      id: randomUUID(),
      runId: input.run.id,
      stepId: input.step.id,
      workOrderId: input.workOrder?.id,
      producedBy: input.executor.agentId,
      origin: "adapter",
      createdAt: new Date().toISOString(),
    };
    await this.record({ type: "evidence.recorded", taskId: input.task.id, runId: input.run.id, payload: evidence });
  }

  private async changeStatus(runId: string, status: RunStatus, activeStepId?: string, reason?: string): Promise<void> {
    const run = this.requireRun(runId);
    // The write-time half of the state machine. Replay no longer validates a
    // recorded transition, so an executor's illegal change is refused here,
    // before it becomes a permanent journal event.
    // 状态机的写入端。重放不再校验记录中的转换，因此执行器的非法变更在这里、在变成永久
    // Journal 事件之前被拒绝。
    assertTransition(run.status, status);
    await this.record({
      type: "run.status_changed",
      taskId: run.taskId,
      runId,
      payload: { status, activeStepId, ...(reason === undefined ? {} : { reason }) },
    });
  }

  private async record(input: Parameters<JournalStore["append"]>[0]): Promise<void> {
    const guard = input.runId === undefined ? undefined : this.#executionGuards.get(input.runId);
    if (guard?.signal?.aborted) throw new Error(`Run ${input.runId} lost its execution claim.`);
    if (guard?.ownerId !== undefined && this.#journal.appendClaimed === undefined) throw new Error("The journal does not support fenced writes.");
    const event = guard?.ownerId === undefined
      ? await this.#journal.append(input)
      : await this.#journal.appendClaimed!(input, { runId: input.runId!, ownerId: guard.ownerId });
    this.#applyEvent(event);
  }

  private async recordBatch(inputs: Parameters<JournalStore["append"]>[0][]): Promise<void> {
    const runId = inputs[0]?.runId;
    const guard = runId === undefined ? undefined : this.#executionGuards.get(runId);
    if (guard?.signal?.aborted) throw new Error(`Run ${runId} lost its execution claim.`);
    if (guard?.ownerId !== undefined && this.#journal.appendBatchClaimed === undefined) throw new Error("The journal does not support fenced writes.");
    if (guard?.ownerId === undefined && this.#journal.appendBatch === undefined) throw new Error("The journal cannot atomically finalize a run.");
    const events = guard?.ownerId === undefined
      ? await this.#journal.appendBatch!(inputs)
      : await this.#journal.appendBatchClaimed!(inputs, { runId: runId!, ownerId: guard.ownerId });
    for (const event of events) this.#applyEvent(event);
  }

  private async recordIfStatus(inputs: Parameters<JournalStore["append"]>[0][], runId: string, status: RunStatus): Promise<void> {
    if (this.#journal.appendBatchIfStatus === undefined) {
      await this.refresh();
      const current = this.requireRun(runId).status;
      if (current !== status) throw new Error(`Run ${runId} status changed from ${status} to ${current}.`);
      await this.recordBatch(inputs);
      return;
    }
    const events = await this.#journal.appendBatchIfStatus(inputs, { runId, status });
    for (const event of events) this.#applyEvent(event);
  }

  /**
   * The only place an event reaches the projection. Advancing the applied
   * sequence here — not only in the replay loop — is what keeps an incremental
   * refresh correct: an event applied by any other path that did not advance it
   * would be applied a second time on the next refresh, and a status event
   * replayed twice is a transition the state machine rightly refuses.
   * 事件进入投影的唯一入口。在这里（而不只是在重放循环里）推进已应用序号，正是增量刷新正确的前提：
   * 任何其他路径应用了事件却没推进序号，下次刷新就会重复应用，而状态事件重放两次就是状态机理应拒绝的转移。
   */
  #applyEvent(event: JournalEvent): void {
    this.#state = reduceEvent(this.#state, event);
    if (event.sequence > this.#appliedSequence) this.#appliedSequence = event.sequence;
  }

  private requireRun(runId: string): Run {
    const run = this.#state.runs[runId];
    if (run === undefined) {
      throw new Error(`Unknown run: ${runId}`);
    }
    return run;
  }

  private requireTask(taskId: string): Task {
    const task = this.#state.tasks[taskId];
    if (task === undefined) {
      throw new Error(`Unknown task: ${taskId}`);
    }
    return task;
  }

  private requirePlan(run: Run): WorkPlan {
    if (run.planId === undefined || this.#state.plans[run.planId] === undefined) {
      throw new Error(`Run ${run.id} has no plan.`);
    }
    return this.#state.plans[run.planId];
  }

  private stepHasCompletedEvidence(runId: string, step: PlanStep): boolean {
    if (step.subagents === undefined) {
      return (this.#state.evidenceByRun[runId] ?? []).some((item) => item.stepId === step.id && item.workOrderId === undefined);
    }
    return step.subagents.every((order) => this.workOrderHasCompletedEvidence(runId, order.id));
  }

  private workOrderHasEvidence(runId: string, workOrderId: string): boolean {
    return (this.#state.evidenceByRun[runId] ?? []).some((item) => item.workOrderId === workOrderId);
  }

  private workOrderHasCompletedEvidence(runId: string, workOrderId: string): boolean {
    const subagent = this.#state.subagents[subagentKey(runId, workOrderId)];
    const verification = this.#state.subagentVerificationByKey[subagentKey(runId, workOrderId)];
    return subagent?.status === "completed"
      && this.workOrderHasEvidence(runId, workOrderId)
      && verification?.passed === true;
  }
}

interface WorkspaceRecoveryAssessment {
  decision: "rerun" | "reconciled" | "blocked";
  category: FailureCategory;
  reason: string;
  changes: WorkspaceChange[];
  checkpoint?: string;
}

function assertPlanIsExecutable(steps: PlanStep[], knownAgentIds?: Set<string>): void {
  if (steps.length === 0) {
    throw new Error("A plan must contain at least one step.");
  }
  const stepIds = new Set(steps.map((step) => step.id));
  if (stepIds.size !== steps.length) {
    throw new Error("Plan step identifiers must be unique.");
  }
  const workOrderIds = new Set<string>();
  for (const step of steps) {
    assertNonEmpty(step.id, "Plan step id");
    assertNonEmpty(step.title, `Plan step ${step.id} title`);
    assertNonEmpty(step.instructions, `Plan step ${step.id} instructions`);
    assertWorkerBrief(step.workerBrief, `Plan step ${step.id}`);
    if (!riskClasses.has(step.risk)) {
      throw new Error(`Plan step ${step.id} has an invalid risk class.`);
    }
    if (!Array.isArray(step.acceptanceCriteria) || step.acceptanceCriteria.length === 0) {
      throw new Error(`Plan step ${step.id} needs one or more acceptance criteria.`);
    }
    if (step.scopes !== undefined) {
      if (!Array.isArray(step.scopes)) throw new Error(`Plan step ${step.id} scopes must be an array.`);
      step.scopes.forEach((scope, index) => parseScope(scope, `Plan step ${step.id} scopes[${index}]`));
    }
    if (step.sourceWorkspace !== undefined) {
      const scopes = step.scopes ?? [];
      const sourceWorkspace = parseScope({ domain: "files", resource: step.sourceWorkspace, access: "write" }).resource;
      if (step.risk !== "reversible_write" || sourceWorkspace !== canonicalPath(sourceWorkspace) || isForbiddenPath(sourceWorkspace)
        || scopes.length === 0 || scopes.some((scope) => scope.domain !== "files" || scope.access !== "write"
          || isForbiddenPath(scope.resource) || !pathWithin(sourceWorkspace, canonicalPath(scope.resource)))) {
        throw new Error(`Plan step ${step.id} needs a reversible write scope on its source workspace.`);
      }
    }
    if ((step.agentId === undefined) === (step.subagents === undefined)) {
      throw new Error(`Plan step ${step.id} must have exactly one executor or one subagent group.`);
    }
    if (
      step.agentId !== undefined
      && (
        !Array.isArray(step.requiredCapabilities)
        || step.requiredCapabilities.length === 0
        || step.requiredCapabilities.some((item) => typeof item !== "string" || item.trim().length === 0)
      )
    ) {
      throw new Error(`Plan step ${step.id} needs one or more required capabilities.`);
    }
    // An executor named here but absent from the registry cannot be caught
    // later without the owner first seeing an accepted run.
    // 在此命名但不在注册表中的执行者，如果不在这里拦住，所有者就会先看到一个已接受的 Run。
    if (step.agentId !== undefined && knownAgentIds !== undefined && !knownAgentIds.has(step.agentId)) {
      throw new Error(
        `Plan step ${step.id} names unknown executor "${step.agentId}". `
        + `Known executors: ${[...knownAgentIds].sort().join(", ") || "(none configured)"}.`,
      );
    }
    // The risk class is a proposal; the capabilities are what the work actually
    // needs. A step that requires filesystem_write but declares itself
    // read_only would execute writes behind a label the policy engine treats
    // as safe — the floor is recalculated from the capabilities, so the label
    // cannot undersell the work.
    // 风险等级只是提案；能力才是工作真正需要的东西。一个要求 filesystem_write 却自称
    // read_only 的步骤，会在 Policy 引擎视为安全的标签背后执行写入——下限由能力重新
    // 计算，因此标签无法贱卖工作。
    assertRiskFloor(step.id, "Plan step", step.risk, step.requiredCapabilities);
    if (step.subagents !== undefined) {
      for (const order of step.subagents) {
        if (workOrderIds.has(order.id)) {
          throw new Error(`Work order identifier ${order.id} must be unique across the whole plan.`);
        }
        workOrderIds.add(order.id);
      }
      assertSubagentOrders(step.id, step.subagents, step.risk, knownAgentIds);
    }
  }
}

function assertSubagentOrders(
  stepId: string,
  orders: SubagentWorkOrder[],
  stepRisk: RiskClass,
  knownAgentIds?: Set<string>,
): void {
  if (orders.length === 0) {
    throw new Error(`Plan step ${stepId} has an empty subagent group.`);
  }
  const ids = new Set(orders.map((order) => order.id));
  if (ids.size !== orders.length) {
    throw new Error(`Subagent work order identifiers for step ${stepId} must be unique.`);
  }
  for (const order of orders) {
    assertNonEmpty(order.id, `Work order id in step ${stepId}`);
    assertNonEmpty(order.title, `Work order ${order.id} title`);
    assertNonEmpty(order.objective, `Work order ${order.id} objective`);
    assertWorkerBrief(order.workerBrief, `Work order ${order.id}`);
    if (
      !Array.isArray(order.acceptanceCriteria)
      || order.acceptanceCriteria.length === 0
      || order.acceptanceCriteria.some((item) => typeof item !== "string" || item.trim().length === 0)
    ) {
      throw new Error(`Subagent work order ${order.id} needs one or more acceptance criteria.`);
    }
    if (
      !Array.isArray(order.requiredCapabilities)
      || order.requiredCapabilities.length === 0
      || order.requiredCapabilities.some((item) => typeof item !== "string" || item.trim().length === 0)
    ) {
      throw new Error(`Subagent work order ${order.id} needs one or more required capabilities.`);
    }
    if (!riskClasses.has(order.risk)) {
      throw new Error(`Subagent work order ${order.id} has an invalid risk class.`);
    }
    // Same recalculated floor as the step above, for the same reason.
    // 与上面步骤相同的重算下限，理由也相同。
    assertRiskFloor(order.id, "Subagent work order", order.risk, order.requiredCapabilities);
    // The step's risk is what the policy engine gates on and what the verifier
    // demands receipts for. A child order that is riskier than the step it
    // hangs under would execute an irreversible action behind a `read_only`
    // label, bypassing both. Risk may narrow going down the tree, never widen.
    // 步骤的 risk 是 Policy 引擎把关的依据，也是 Verifier 索要 receipt 的依据。比所挂靠步骤
    // 更危险的子工作单，会在 `read_only` 标签背后执行不可逆动作，同时绕过两者。
    // 风险沿树向下只能收窄，绝不能放宽。
    if (riskRank(order.risk) > riskRank(stepRisk)) {
      throw new Error(
        `Subagent work order ${order.id} has risk "${order.risk}", which exceeds the risk "${stepRisk}" of step ${stepId}. `
        + `Raise the step's risk class to at least "${order.risk}" so approval and verification apply.`,
      );
    }
    if (order.agentId !== undefined && knownAgentIds !== undefined && !knownAgentIds.has(order.agentId)) {
      throw new Error(
        `Subagent work order ${order.id} names unknown executor "${order.agentId}". `
        + `Known executors: ${[...knownAgentIds].sort().join(", ") || "(none configured)"}.`,
      );
    }
    if (!Array.isArray(order.inputs)) {
      throw new Error(`Subagent work order ${order.id} needs an input contract.`);
    }
    if (!Array.isArray(order.expectedArtifacts) || order.expectedArtifacts.length === 0) {
      throw new Error(`Subagent work order ${order.id} needs an artifact contract.`);
    }
    for (const artifact of order.expectedArtifacts) {
      assertNonEmpty(artifact.id, `Artifact id in work order ${order.id}`);
      assertNonEmpty(artifact.description, `Artifact ${artifact.id} description in work order ${order.id}`);
      if (!evidenceKinds.has(artifact.kind)) {
        throw new Error(`Artifact ${artifact.id} in work order ${order.id} has an invalid evidence kind.`);
      }
    }
    const artifactIds = new Set(order.expectedArtifacts.map((artifact) => artifact.id));
    if (artifactIds.size !== order.expectedArtifacts.length) {
      throw new Error(`Subagent work order ${order.id} has duplicate artifact contract ids.`);
    }
    if (!order.expectedArtifacts.some((artifact) => artifact.required)) {
      throw new Error(`Subagent work order ${order.id} must require at least one artifact.`);
    }
    // A read-only work order cannot produce artifact, receipt or test evidence:
    // its tools are read-only, so the only contract it can satisfy is a read
    // observation. Rejecting the plan here names the contradiction before a
    // worker runs; otherwise verification fails after the work is done.
    // 只读工单产不出 artifact、receipt 或 test 证据：它的工具只有读，能满足的合同只有
    // 读取观察。在这里拒绝计划，能在 Worker 启动前指出矛盾；否则验证会在工作完成之后失败。
    const unproducible = order.expectedArtifacts.find((artifact) => (
      artifact.required && (artifact.kind === "artifact" || artifact.kind === "receipt" || artifact.kind === "test")
    ));
    if (order.risk === "read_only" && unproducible !== undefined) {
      throw new Error(
        `Subagent work order ${order.id} is read_only but requires ${unproducible.kind} evidence (${unproducible.id}). `
        + `A read-only worker can only record observation or tool_result evidence; raise the work order's risk to "reversible_write" if it must write, or change the contract kind.`,
      );
    }
    if (order.scopes !== undefined) {
      if (!Array.isArray(order.scopes) || order.scopes.length === 0) {
        throw new Error(`Subagent work order ${order.id} scopes must be a non-empty array when present.`);
      }
      order.scopes.forEach((scope, index) => parseScope(scope, `Subagent work order ${order.id} scopes[${index}]`));
      if (order.risk === "read_only" && order.scopes.some((scope) => scope.access !== "read")) {
        throw new Error(`Subagent work order ${order.id} is read_only and cannot declare write scopes.`);
      }
    }
    assertBudget(order);
    if (
      (order.risk === "external_side_effect" || order.risk === "irreversible")
      && order.budget.maxAttempts !== 1
    ) {
      throw new Error(
        `Subagent work order ${order.id} can cause external or irreversible effects and must use maxAttempts=1.`,
      );
    }
    if (order.dependsOn !== undefined && !Array.isArray(order.dependsOn)) {
      throw new Error(`Subagent work order ${order.id} dependencies must be an array.`);
    }
    for (const dependencyId of order.dependsOn ?? []) {
      if (!ids.has(dependencyId) || dependencyId === order.id) {
        throw new Error(`Subagent work order ${order.id} has an invalid dependency: ${dependencyId}.`);
      }
    }
    for (const workInput of order.inputs) {
      assertNonEmpty(workInput.name, `Input name in work order ${order.id}`);
      assertNonEmpty(workInput.description, `Input ${workInput.name} description in work order ${order.id}`);
      if (
        workInput.sourceWorkOrderId !== undefined
        && !(order.dependsOn ?? []).includes(workInput.sourceWorkOrderId)
      ) {
        throw new Error(
          `Input ${workInput.name} in work order ${order.id} references ${workInput.sourceWorkOrderId} without a dependency.`,
        );
      }
    }
  }
  assertAcyclicWorkOrders(stepId, orders);
}

function assertAcyclicWorkOrders(stepId: string, orders: SubagentWorkOrder[]): void {
  const byId = new Map(orders.map((order) => [order.id, order]));
  const visiting = new Set<string>();
  const visited = new Set<string>();

  const visit = (id: string): void => {
    if (visited.has(id)) return;
    if (visiting.has(id)) {
      throw new Error(`Subagent work orders for step ${stepId} contain a dependency cycle at ${id}.`);
    }
    visiting.add(id);
    for (const dependency of byId.get(id)?.dependsOn ?? []) visit(dependency);
    visiting.delete(id);
    visited.add(id);
  };
  for (const order of orders) visit(order.id);
}

function isolationAudit(workspace: { isolation?: IsolatedWorkspace }): Record<string, unknown> {
  if (workspace.isolation === undefined) return {};
  return {
    workspaceIsolation: {
      kind: workspace.isolation.kind,
      path: workspace.isolation.path,
      ownerPath: workspace.isolation.ownerPath,
    },
  };
}

interface ExecutionWorkspace {
  path?: string;
  isolation?: IsolatedWorkspace;
  retainSandbox?: boolean;
}

function namedFilesForIsolation(step: PlanStep, workOrder?: SubagentWorkOrder): string[] {
  const names = extractFileExpectations(step).map((item) => item.path);
  for (const artifact of workOrder?.expectedArtifacts ?? []) {
    if (looksLikeRelativeFile(artifact.description)) names.push(artifact.description.trim());
  }
  return [...new Set(names)];
}

function summarizeIsolatedApply(result: {
  copied: string[];
  skipped: Array<{ path: string; reason: string }>;
  leftover: string[];
  sandboxRetained: boolean;
  isolatedPath: string;
}): string {
  const copied = result.copied.length === 0
    ? "No named files were copied into the live project."
    : `Copied into the live project: ${result.copied.join(", ")}.`;
  if (!result.sandboxRetained) return `${copied} Isolated sandbox removed.`;
  const leftover = result.leftover.length === 0
    ? "No extra isolated writes."
    : `Leftover isolated writes: ${result.leftover.join(", ")}.`;
  const skipped = result.skipped.length === 0
    ? ""
    : ` Not copied: ${result.skipped.map((item) => `${item.path} (${item.reason})`).join("; ")}.`;
  return `${copied} ${leftover}${skipped} Inspect ${result.isolatedPath}.`;
}

/**
 * sha256 over the judge's input, canonicalised by sorted keys, so a later
 * reader can check which evidence the verdict was about without storing the
 * whole prompt twice.
 * 对裁判输入按键排序规范化后的 sha256，使后来的读者无需把整段提示词再存一份，也能核对
 * 这个判定针对的是哪些证据。
 */
function judgeInputDigest(input: ArtifactJudgeInput): string {
  const hash = createHash("sha256");
  hash.update(stableJudgeJson(input));
  return hash.digest("hex");
}

function stableJudgeJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJudgeJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJudgeJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function assertBudget(order: SubagentWorkOrder): void {
  if (typeof order.budget !== "object" || order.budget === null) {
    throw new Error(`Subagent work order ${order.id} needs an execution budget.`);
  }
  // Duration and attempts are the limits the Kernel and black-box workers
  // actually apply. Model/tool ceilings are optional declarations: a CLI
  // subprocess cannot report those counts, so requiring them was a lie.
  // 时长与尝试次数才是 Kernel 和黑盒 Worker 真正执行的上限。模型/工具次数是可选声明：
  // CLI 子进程报不出这些计数，强制要求它们等于在合同里撒谎。
  for (const name of ["maxAttempts"] as const) {
    if (!Number.isInteger(order.budget[name]) || order.budget[name] < 1) {
      throw new Error(`Subagent work order ${order.id} has an invalid budget value for ${name}.`);
    }
  }
  const durationMs = order.budget.maxDurationMs;
  if (durationMs !== undefined && (!Number.isInteger(durationMs) || durationMs < 1)) {
    throw new Error(`Subagent work order ${order.id} has an invalid budget value for maxDurationMs.`);
  }
  for (const name of ["maxModelCalls", "maxToolCalls"] as const) {
    const value = order.budget[name];
    if (value === undefined) continue;
    if (!Number.isInteger(value) || value < 1) {
      throw new Error(`Subagent work order ${order.id} has an invalid advisory budget value for ${name}.`);
    }
  }
}

function assertNonEmpty(value: string, label: string): void {
  if (typeof value !== "string" || value.trim().length === 0) throw new Error(`${label} cannot be empty.`);
}

/**
 * A brief is optional, but when present it must be bounded text. An empty or
 * oversized brief is a proposal error, not a worker task.
 * 简报可选，存在时必须有界。空简报或超长简报是提案错误，不是 Worker 任务。
 */
function assertWorkerBrief(value: unknown, label: string): void {
  if (value === undefined) return;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${label} workerBrief must be a non-empty string when present.`);
  }
  if (value.trim().length > WORKER_BRIEF_MAX_CHARS) {
    throw new Error(`${label} workerBrief is too long; keep it under ${WORKER_BRIEF_MAX_CHARS.toLocaleString("en-US")} characters.`);
  }
}

const riskClasses = new Set(["read_only", "reversible_write", "external_side_effect", "irreversible"]);

/**
 * Risk ordered by how hard the effect is to take back. Comparison is what lets
 * the Kernel refuse a plan that hides a dangerous child under a safe parent.
 * 按“后果有多难收回”排序的风险等级。有了可比较性，Kernel 才能拒绝把危险子项藏在安全
 * 父项下的计划。
 */
const RISK_ORDER: RiskClass[] = ["read_only", "reversible_write", "external_side_effect", "irreversible"];

function riskRank(risk: RiskClass): number {
  return RISK_ORDER.indexOf(risk);
}

function trustedReceiptProducers(port: ConnectorActionPort): string[] {
  return [...new Set(port.actions.map((action) => `connector:${action.connectorId}`))];
}

/**
 * The risk floor implied by what the work says it needs.
 *
 * The risk class on a step is the model's proposal. The Kernel recalculates a
 * floor from the required capabilities — the step's own declaration of what
 * will actually be done — and refuses any label that undersells it. This is
 * the boundary the review asked for: the model proposes the risk, the Kernel
 * derives what the risk must at least be, and the larger of the two governs.
 *
 * 由工作自称所需的能力推出的风险下限。
 *
 * 步骤上的风险等级是模型的提案。Kernel 从 requiredCapabilities——步骤自己对将要做什么
 * 的声明——重算一个下限，并拒绝任何贱卖它的标签。这正是评审要的那条边界：模型提议
 * 风险，Kernel 推导风险至少必须是什么，两者之中更大者生效。
 */
function assertRiskFloor(id: string, what: string, declared: RiskClass, requiredCapabilities: unknown): void {
  if (!Array.isArray(requiredCapabilities)) return;
  const capabilities = requiredCapabilities.filter((item): item is string => typeof item === "string");
  let floor: RiskClass = "read_only";
  if (capabilities.includes("external_action")) {
    floor = "external_side_effect";
  } else if (capabilities.includes("filesystem_write")) {
    floor = "reversible_write";
  }
  if (riskRank(declared) < riskRank(floor)) {
    throw new Error(
      `${what} ${id} declares risk "${declared}" but requires ${capabilities.includes("external_action") ? "external_action" : "filesystem_write"}. `
      + `The risk class is recalculated from the capabilities: raise it to at least "${floor}" `
      + `so approval and verification see the work for what it does.`,
    );
  }
}
const evidenceKinds = new Set(["artifact", "tool_result", "receipt", "test", "observation"]);

/**
 * Receipts attest that an external action really happened, so an adapter must
 * opt in explicitly; every other evidence kind is granted by default.
 * Receipt 用于证明外部动作确实发生，Adapter 必须显式声明才可记录；其余 Evidence 类型默认授予。
 */
function evidenceAuthorization(capabilities: RuntimeCapabilities): ReadonlySet<Evidence["kind"]> {
  return new Set(capabilities.evidenceKinds ?? ["artifact", "tool_result", "test", "observation"]);
}

function redactSecretText(value: string): string {
  return value
    .replace(/-----BEGIN [^-]+ PRIVATE KEY-----[\s\S]*?-----END [^-]+ PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]")
    .replace(/\b(sk|rk)-[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_TOKEN]")
    .replace(/\b(ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, "[REDACTED_TOKEN]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*\b/gi, "Bearer [REDACTED]")
    // Preserve JSON structure: quoted pairs stay quoted, and unquoted values
    // stop at JSON punctuation instead of consuming closing quotes or braces.
    // 保留 JSON 结构：带引号键值保持引号，无引号值在 JSON 标点处停止，避免吞掉结束引号或括号。
    .replace(/"(api[_-]?key|token|secret|password|authorization|credential)"\s*:\s*"(?:\\.|[^"\\])*"/gi, '"$1":"[REDACTED]"')
    .replace(/\b(api[_-]?key|token|secret|password|authorization|credential)\b\s*[:=]\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s"',}\]]+)/gi, (match, key: string, assigned: string) =>
      secretLooksLikeValue(assigned) ? `${key}=[REDACTED]` : match);
}

function secretLooksLikeValue(raw: string): boolean {
  // A quoted value is an explicit assignment (`password: "..."`), so keep
  // redacting it. An unquoted plain lowercase word is usually prose that
  // happens to follow the label ("password: required", "token: missing") —
  // redacting it corrupted Worker summaries and evidence read back by the
  // Main Agent. Digits, symbols, and long opaque strings are still redacted.
  // 带引号的值是显式赋值（`password: "..."`），继续脱敏。无引号的小写纯字母单词
  // 通常只是跟在标签后的正文（如“password: required”“token: missing”）——脱敏
  // 它会破坏 Worker 摘要与 Main Agent 读回的证词。含数字、符号或足够长的
  // 不透明字符串仍然脱敏。
  if (/^["']/u.test(raw)) return true;
  const trimmed = raw.replace(/[.,;:)\]}]+$/u, "");
  if (trimmed.length === 0) return false;
  if (/^[a-z][a-z-]*$/u.test(trimmed) && trimmed.length < 16) return false;
  return true;
}

function matchingJsonBrace(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const character = text[index]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === "\"") inString = false;
      continue;
    }
    if (character === "\"") {
      inString = true;
    } else if (character === "{") {
      depth += 1;
    } else if (character === "}") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function redactJsonValue(value: unknown): unknown {
  if (typeof value === "string") return redactSecretText(value);
  if (Array.isArray(value)) return value.map(redactJsonValue);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [
      key,
      /^(?:api[_-]?key|token|secret|password|authorization|credential)$/i.test(key)
        ? "[REDACTED]"
        : redactJsonValue(entry),
    ]));
  }
  return value;
}

/**
 * Redact secrets inside parseable JSON objects while preserving their
 * structure. A regex that crosses JSON strings or punctuation can destroy a
 * verifier's structured verdict; parsing and reserializing avoids that.
 * 在可解析的 JSON 对象内部脱敏并保留结构。跨 JSON 字符串或标点的正则会破坏验证者的
 * 结构化结论；先解析再序列化可以避免。
 */
function redactJsonFragments(text: string): string {
  let output = "";
  let index = 0;
  while (index < text.length) {
    const start = text.indexOf("{", index);
    if (start === -1) {
      output += text.slice(index);
      break;
    }
    const end = matchingJsonBrace(text, start);
    if (end === -1) {
      output += text.slice(index);
      break;
    }
    try {
      const parsed: unknown = JSON.parse(text.slice(start, end + 1));
      output += text.slice(index, start) + JSON.stringify(redactJsonValue(parsed));
      index = end + 1;
    } catch {
      output += text.slice(index, start + 1);
      index = start + 1;
    }
  }
  return output;
}

/** Redact secrets in audit text and structured verdicts. 在审计文本与结构化结论中脱敏。 */
export function redactAuditText(value: string): string {
  return redactSecretText(redactJsonFragments(value));
}

function mergeScopes(scopes: readonly Scope[]): Scope[] {
  const seen = new Set<string>();
  const merged: Scope[] = [];
  for (const scope of scopes) {
    const key = `${scope.domain}\u0000${scope.access}\u0000${scope.resource}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(scope);
  }
  return merged;
}

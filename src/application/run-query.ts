import { randomUUID } from "node:crypto";

import { canonicalPath } from "../authority/scope.ts";
import { createConfiguredAgentRegistry } from "../workers/configured-worker-registry.ts";
import { workCapabilitiesForRole } from "../workers/capabilities.ts";
import type { AgentRegistry, MemoryCandidate, OwnerDecisionNotifier, PlanStep, PolicyJudge, TriggerKind, VerificationResult } from "../core/contracts.ts";
import { createRuntimeAssembly } from "../core/runtime-factory.ts";
import { isAgentWorkspace } from "../core/agent-workspace.ts";
import type { CloneRuntime, DispatchResult } from "../core/runtime.ts";
import type { JournalStore } from "../core/journal.ts";
import { GovernedMemorySource, MdMemoryStore } from "../memory/md-memory-store.ts";
import { isAutoPromotableCandidate, MemoryGovernance } from "../memory/memory-governance.ts";
import { buildFallbackPlan, buildResponsibilityPlan, isReadOnlyRequest, type DispatchResponsibility } from "../planning/fallback-planner.ts";
import { readRunResult, readWorkOrderResults, type RunResultSummary, type WorkOrderResultSummary } from "../core/run-result.ts";
import { attachMainAgentBrief, normalizeWorkerBrief } from "../planning/worker-brief.ts";
import { reconcileCommitments } from "../state/commitment-reconciler.ts";
import { createEnvironmentWorkPlanner, type PlanningAgent, type WorkPlanner } from "../planning/llm-planner.ts";
import { defaultWorkerProfiles, type CloneSettings, type WorkerProfile } from "../config/worker-settings.ts";
import { classifyDeclaredIntent, classifyIntent } from "../main-agent/intent-classifier.ts";
import { routeTask } from "../main-agent/agent-router.ts";
import { assignWorkersPerStep, type StepAssignment } from "../main-agent/plan-routing.ts";
import { buildMemoryContextFromCandidates } from "../main-agent/memory-context-builder.ts";
import { describeWorkers } from "../main-agent/worker-descriptors.ts";
import { JournalDispatchRecorder } from "../main-agent/dispatch-recorder.ts";
import type { DispatchBlockedCode } from "../main-agent/dispatch-contracts.ts";
import { recordUsage } from "../observability/usage.ts";
import { logJson } from "../observability/json-log.ts";
import type { MemoryPipeline } from "../memory/memory-pipeline.ts";

export interface QueryRunResult {
  runId: string;
  status: DispatchResult["status"] | "blocked" | "cancelled";
  activeStepId?: string;
  failureReason?: string;
  subagentsCompleted: number;
  memoryCandidatesProposed: number;
  /** Present when routing refused rather than substituting a worker. 路由拒绝而非替换 Worker 时存在。 */
  blocked?: { code: DispatchBlockedCode; reason: string; requestedAgentId?: string };
  /** Which worker the router chose, and why. 路由器选择了哪个 Worker，以及原因。 */
  routing?: { selectedAgentId: string; source: string; usedMemoryIds: readonly string[] };
  /** Work-order results for subagent waves, present when read back after execution. 子 Agent 工作单的最终结果（执行后读取时存在）。 */
  workOrderResults?: readonly WorkOrderResultSummary[];
  /**
   * The effective executor of each step or work order. The task-level routing
   * field names a default; this is what actually ran.
   * 每个步骤或工作单的实际执行者。任务级路由字段给出的是默认值；这里才是真正运行的。
   */
  assignments?: readonly StepAssignment[];
  /** The run's last durable answer, already redacted. Run 的最后一条持久答复，已脱敏。 */
  result?: RunResultSummary;
  /** What the Kernel checked, including criteria it could not check mechanically. Kernel 校验了什么，包括无法机械检查的标准。 */
  verification?: VerificationResult;
}

export interface QueryWorkflowOptions {
  /** Upper bound in ms for `executeQueryRunInline` to wait if the daemon's queue already claimed the Run. 若守护进程队列已抢先领取，`executeQueryRunInline` 等待其上界（毫秒）。 */
  inlineWaitMaxMs?: number;
  workspacePath?: string;
  /**
   * A registered isolated worktree that confines every reversible-write step.
   * It must equal workspacePath and come from create_workspace.
   * 限制每个可逆写入步骤的已登记隔离工作树。它必须等于 workspacePath，并由 create_workspace 创建。
   */
  sourceWorkspace?: string;
  /**
   * Owner-facing notification when the run stops for an approval or a review.
   * The scheduler and the desktop request route pass the daemon notifier; tests
   * leave it unset.
   * 当 Run 因审批或复核停下时面向所有者的通知。调度器与桌面请求路由传入守护进程通知器；
   * 测试不设置。
   */
  ownerDecisionNotifier?: OwnerDecisionNotifier;
  /**
   * Test seam: replace the model appeal against a policy denial. Production
   * leaves it unset and the assembly uses the configured endpoint.
   * 测试切口：替换对 Policy 拒绝的模型上诉。生产不设置，组装使用已配置端点。
   */
  policyJudge?: PolicyJudge;
  /**
   * Test seam and future desktop setting: select an explicit planner.
   * 测试切口与未来桌面端设置：选择一个明确的 Planner。
   */
  planner?: WorkPlanner;
  /**
   * Use the supplied planner even when keyword rules would pick the
   * deterministic read-only step. Reserved for trusted callers that already
   * built an executable plan, such as parallel verification.
   * 即使关键词规则会选择确定性只读步骤，也使用传入的 Planner。仅供已构造可执行计划的受信任调用方使用，例如并行验证。
   */
  forcePlanner?: boolean;
  /**
   * Explicit executor registry. Production leaves this unset so providers come
   * from settings; tests inject scripted adapters instead of reaching a real
   * provider. There is deliberately no implicit fake fallback.
   * 显式的执行者 Registry。生产环境不设置它，Provider 由 Settings 决定；测试注入脚本化
   * Adapter 以避免触达真实 Provider。这里刻意没有隐式的假 Registry 回退。
   */
  agents?: AgentRegistry;
  /**
   * Cancels the run. A caller that stops waiting — the Main Agent's
   * `dispatch_task`, or a desktop turn the owner stopped — must be able to stop
   * the work it started; before this, the run kept executing after the turn
   * ended.
   * 取消 Run。停止等待的调用方——Main Agent 的 `dispatch_task`，或所有者停止的桌面回合——必须
   * 能停掉它启动的工作；此前回合结束后 Run 仍继续执行。
   */
  signal?: AbortSignal;
  /**
   * Ends the post-run extraction wait on shutdown without cancelling the run
   * itself. A scheduled or dispatched run must be allowed to finish; only its
   * queued extraction step gives up, leaving the job journaled for the next
   * start. The extraction lock has no acquisition deadline, so a daemon that
   * waited here could keep shutdown blocked until SIGKILL.
   * 关停时结束运行后的提炼等待，但不取消 Run 本身。定时或派发的 Run 必须允许完成；只有排队
   * 的提炼步骤放弃等待，任务仍写入 Journal 等下次启动。提炼锁没有获取截止时间，在这里等待
   * 会让关停一直阻塞到 SIGKILL。
   */
  memorySignal?: AbortSignal;
}

/**
 * Execute an already-proposed (queued) Run inline and wait for it, then read
 * back its durable answer, work-order results and verification. This is what
 * `propose_work_plan` with `wait: true` uses so a bounded multi-step DAG can
 * return its result inside the Main Agent's turn.
 * 领取一个已提案（已入队）的 Run 并同步执行到完成，然后读回它的持久答复、工作单结果与验证结论。
 * `propose_work_plan` 在 `wait: true` 时走这里，使有界多步 DAG 能在主 Agent 本回合内交回结果。
 */
export async function executeQueryRunInline(
  dataDirectory: string,
  runId: string,
  settings?: CloneSettings,
  options: QueryWorkflowOptions = {},
): Promise<QueryRunResult> {
  const assembly = await createRuntimeAssembly({
    dataDirectory,
    ...(options.workspacePath === undefined ? {} : { workspacePath: options.workspacePath }),
    ...(options.ownerDecisionNotifier === undefined ? {} : { ownerDecisionNotifier: options.ownerDecisionNotifier }),
    ...(options.policyJudge === undefined ? {} : { policyJudge: options.policyJudge }),
    ...(declaredExecutors(settings) ?? {}),
  });
  try {
    const { runtime, memory, failureCatalog, paths } = assembly;
    const workspacePath = paths.workspacePath;
    const run = runtime.getRun(runId);
    if (run.status !== "queued" && run.status !== "waiting_approval" && run.status !== "running") {
      const runResult = await readRunResult(assembly.journal, runId).catch(() => undefined);
      const workOrderResults = await readWorkOrderResults(assembly.journal, runId).catch(() => []);
      return {
        runId: run.id,
        status: run.status,
        ...(run.failureReason === undefined ? {} : { failureReason: run.failureReason }),
        subagentsCompleted: runtime.getSubagentsForRun(runId).filter((item) => item.status === "completed").length,
        memoryCandidatesProposed: 0,
        ...(runResult === undefined ? {} : { result: runResult }),
        ...(workOrderResults.length === 0 ? {} : { workOrderResults }),
      };
    }
    const registry = options.agents ?? await createConfiguredAgentRegistry((settings?.agents ?? defaultWorkerProfiles()).filter((agent) => agent.enabled), {
      dataDirectory,
      workspacePath,
      failureCatalog,
    });
    const result = await executeClaimingRun(assembly.journal, runtime, run.id, registry, options.signal);
    const finalResult = result.status === "running" || result.status === "queued"
      ? await waitForRunSettled(runtime, run.id, options.inlineWaitMaxMs ?? 120_000, options.signal)
      : result;
    const candidates = finalResult.status === "completed"
      ? await processMemorySafely(memory, finalResult.run.id, dataDirectory, assembly.journal, options.memorySignal)
      : [];
    await reconcileCommitments(assembly.journal).catch(() => undefined);
    const runResult = await readRunResult(assembly.journal, finalResult.run.id).catch(() => undefined);
    const workOrderResults = await readWorkOrderResults(assembly.journal, finalResult.run.id).catch(() => []);
    return {
      ...toQueryResult(runtime, finalResult, candidates.length),
      ...(runResult === undefined ? {} : { result: runResult }),
      ...(workOrderResults.length === 0 ? {} : { workOrderResults }),
    };
  } finally {
    assembly.close();
  }
}

/**
 * When the daemon's queue claims the Run a moment before our inline call, its
 * lease makes `executeClaimingRun` return `running` immediately. Wait (bounded,
 * abort-aware, refreshing the projection) for that execution to settle rather
 * than returning an empty `running` answer to the Main Agent.
 * 若守护进程队列抢先一步领取了该 Run，它的租约会让 `executeClaimingRun` 立即返回 `running`。
 * 此时有界地（可中止、刷新投影）等它落定，而不是把空的 `running` 结果交给主 Agent。
 */
async function waitForRunSettled(
  runtime: CloneRuntime,
  runId: string,
  maxMs: number,
  signal?: AbortSignal,
): Promise<DispatchResult> {
  const deadline = Date.now() + Math.max(0, maxMs);
  for (;;) {
    if (signal?.aborted === true) return { run: runtime.getRun(runId), status: "cancelled" };
    await runtime.refresh().catch(() => undefined);
    const run = runtime.getRun(runId);
    const settled = run.status === "completed" || run.status === "failed" || run.status === "cancelled" || run.status === "waiting_review";
    const status: DispatchResult["status"] = settled
      ? run.status
      : run.status === "queued" || run.status === "planning" || run.status === "running" || run.status === "verifying" || run.status === "created"
        ? "queued"
        : run.status;
    if (settled || status === "waiting_approval" || Date.now() >= deadline) {
      return { run, status };
    }
    await new Promise<void>((resolveWait) => {
      const timer = setTimeout(done, 250);
      const onAbort = (): void => { clearTimeout(timer); done(); };
      function done(): void {
        signal?.removeEventListener("abort", onAbort);
        resolveWait();
      }
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}

/**
 * Runs the current Query-to-outcome path: durable trigger, memory recall,
 * planning, Runtime execution, verification, then asynchronous memory work.
 * The function coordinates components; it never lets a planner or worker own
 * the parent Run.
 *
 * 运行当前从 Query 到结果的主链路：持久化触发、记忆召回、规划、Runtime 执行、验证，最后
 * 才异步处理记忆。这个函数只负责协调组件，不会让 Planner 或 Worker 拥有父 Run 的控制权。
 */
/**
 * Read-only requests are planned deterministically. The LLM planner requires a
 * required artifact for every subagent, so it cannot express a request that
 * forbids writing; the deterministic planner has a dedicated read-only step.
 * 只读请求由确定性规划器处理。LLM Planner 要求每个子代理都有必需产物，因此无法表达
 * 禁止写入的请求；确定性规划器有专门的只读步骤。
 */
export function shouldUseDeterministicPlanner(query: string, workerBrief?: string): boolean {
  return isReadOnlyRequest(query) || (workerBrief !== undefined && isReadOnlyRequest(workerBrief));
}

/**
 * When the caller supplied settings explicitly, the Kernel's known executors
 * must be those settings, not the settings file it would otherwise read. The
 * same list decides what a plan may name; letting the two disagree rejected
 * plans that named a worker the caller had just supplied.
 * 调用方显式提供设置时，Kernel 已知的执行者必须来自这份设置，而不是它本来会读的
 * 设置文件。同一份清单决定计划可以点名谁；两者不一致会拒绝刚刚由调用方提供的 Worker。
 */
function declaredExecutors(settings?: CloneSettings): { knownAgentIds: () => Set<string> } | undefined {
  if (settings === undefined) return undefined;
  return {
    knownAgentIds: () => new Set(settings.agents.filter((agent) => agent.enabled).map((agent) => agent.id)),
  };
}

export async function runQuery(
  dataDirectory: string,
  query: string,
  trigger: { kind?: TriggerKind; payload?: Record<string, unknown> } = {},
  settings?: CloneSettings,
  options: QueryWorkflowOptions = {},
): Promise<QueryRunResult> {
  if (options.sourceWorkspace !== undefined) {
    const sourceWorkspace = canonicalPath(options.sourceWorkspace);
    if (options.workspacePath === undefined || canonicalPath(options.workspacePath) !== sourceWorkspace) {
      throw new Error("A source workspace must match the query workspacePath.");
    }
    if (!(await isAgentWorkspace(dataDirectory, sourceWorkspace))) {
      throw new Error("A source workspace must be a registered isolated worktree created by create_workspace.");
    }
  }
  const assembly = await createRuntimeAssembly({
    dataDirectory,
    ...(options.workspacePath === undefined ? {} : { workspacePath: options.workspacePath }),
    ...(options.ownerDecisionNotifier === undefined ? {} : { ownerDecisionNotifier: options.ownerDecisionNotifier }),
    ...(options.policyJudge === undefined ? {} : { policyJudge: options.policyJudge }),
    ...(declaredExecutors(settings) ?? {}),
  });
  // Every exit from this workflow must release the journal handle: the caller
  // owns the clone home and may move or delete it the moment we return.
  // 本工作流的每一个出口都必须释放 Journal 句柄：调用方拥有 clone home，可能在我们
  // 返回的一瞬间就移动或删除它。
  try {
    return await runQueryWithin(assembly, dataDirectory, query, trigger, settings, options);
  } finally {
    assembly.close();
  }
}

async function runQueryWithin(
  assembly: Awaited<ReturnType<typeof createRuntimeAssembly>>,
  dataDirectory: string,
  query: string,
  trigger: { kind?: TriggerKind; payload?: Record<string, unknown> },
  settings: CloneSettings | undefined,
  options: QueryWorkflowOptions,
): Promise<QueryRunResult> {
  const { runtime, memory, failureCatalog, paths, journal } = assembly;
  const workspacePath = paths.workspacePath;
  const { run } = await runtime.acceptTrigger({
    kind: trigger.kind ?? "query",
    summary: query,
    payload: { source: "desktop-client", ...trigger.payload },
  });

  // The same governed store the Kernel dispatches from. Recalling from a second
  // store here would let this path act on memories the owner never promoted.
  // 与 Kernel 派发时使用的同一个受治理 Store。若在此处从第二个 Store 召回，这条路径就会
  // 基于所有者从未提升过的记忆行事。
  const memoryStore = new GovernedMemorySource(paths.dataDirectory, 4, journal);
  const recalled = await memoryStore.recall(query, run.id);
  await runtime.recordMemoryRecall(run.id, query, recalled.map((item) => ({
    id: item.memory.id,
    summary: item.memory.summary,
    score: item.score,
    matchedTerms: item.matchedTerms,
  })));
  // Reuses the recall above rather than opening a second store: two views of
  // memory could disagree, and only one of them would be journaled.
  // 复用上面的召回而不是另开一个存储：两份记忆视图可能互相矛盾，而只有一份会被记入 Journal。
  const memoryContext = buildMemoryContextFromCandidates(recalled.map((item) => ({
    id: item.memory.id,
    summary: item.memory.summary,
    score: item.score,
  })));

  const agents = settings?.agents ?? defaultWorkerProfiles();
  const recalledMemories = recalled.map((item) => item.memory.summary);

  // Routing happens before planning: a request the owner made explicitly must
  // be honoured or refused, and refusing after a plan exists would leave a run
  // that looks planned but can never legitimately execute.
  // 路由发生在规划之前：所有者显式提出的请求要么被满足要么被拒绝；若在计划已存在之后
  // 才拒绝，就会留下一个看似已规划、却永远无法合法执行的 Run。
  const rawResponsibility = trigger.payload?.responsibility;
  if (rawResponsibility !== undefined && rawResponsibility !== "read" && rawResponsibility !== "write") {
    throw new Error(`Unknown dispatch responsibility: ${String(rawResponsibility)}.`);
  }
  const intent = rawResponsibility === "read" || rawResponsibility === "write"
    ? classifyDeclaredIntent(query, { knownAgentIds: agents.map((agent) => agent.id) }, rawResponsibility)
    : classifyIntent(query, { knownAgentIds: agents.map((agent) => agent.id) });
  // An injected registry is the statement of what can run here; the production
  // path configures every agent in-process, so all of them are available.
  // 注入的 Registry 是此处能运行什么的声明；生产路径把所有 Agent 都配置在进程内，
  // 因此它们都可用。
  const workerStatuses = options.agents === undefined
    ? agents.map((agent) => ({ id: agent.id, installed: true }))
    : options.agents.list().map((adapter) => ({ id: adapter.id, installed: true }));
  const routed = routeTask({
    taskId: run.id,
    intent,
    workers: describeWorkers(agents, workerStatuses),
    ...(memoryContext === undefined ? {} : { memory: memoryContext }),
  });

  const recorder = new JournalDispatchRecorder(journal);
  if (routed.status === "blocked") {
    await recorder.recordBlocked(routed);
    await runtime.failRun(run.id, `${routed.code}: ${routed.reason}`);
    return {
      runId: run.id,
      status: "blocked",
      subagentsCompleted: 0,
      memoryCandidatesProposed: 0,
      blocked: {
        code: routed.code,
        reason: routed.reason,
        ...(routed.requestedAgentId === undefined ? {} : { requestedAgentId: routed.requestedAgentId }),
      },
    };
  }
  await recorder.recordDecision(routed.decision);

  // The planner may only assign the worker routing already settled on, so a
  // model cannot quietly reroute the owner's explicit choice.
  // Planner 只能指派路由已经确定的那个 Worker，因此模型无法悄悄改写所有者的显式选择。
  const selectedId = routed.decision.selectedAgentId;
  // An explicit request is the owner speaking about the whole task, so it pins
  // every step. Otherwise the planner may compose a plan across the configured
  // roles, and per-step routing keeps each assignment authorized.
  // 显式指定是所有者在谈论整个任务，因此它钉住每一个步骤。否则 Planner 可以跨越所有者
  // 配置的角色来编排计划，再由按步骤路由保证每次指派都获得授权。
  const routableAgents = routed.decision.source === "explicit"
    ? agents.filter((agent) => agent.id === selectedId)
    : agents.filter((agent) => agent.enabled);
  const planner = options.planner ?? createEnvironmentWorkPlanner();
  // The LLM planner is opt-in. Without credentials the deterministic local
  // policy still produces a plan and states exactly why it chose that graph.
  // LLM Planner 是显式开启的。没有凭据时，确定性的本地策略仍会产出计划，
  // 并明确说明它为何选择当前任务图。
  let plan;
  try {
    // The Main Agent's brief travels in the trigger payload. It is normalized
    // before planning so a malformed or oversized brief is rejected here rather
    // than reaching a worker.
    // 主 Agent 的简报随触发载荷传递。规划前先归一化，使畸形或超长的简报在这里被拒绝，
    // 而不是抵达 Worker。
    const workerBrief = normalizeWorkerBrief(trigger.payload?.workerBrief);
    // The Main Agent declares what the dispatch is for. When present, that
    // choice replaces the keyword planner's read/write guess and carries the
    // caller's acceptance criteria into the step.
    // 主 Agent 声明这次派发是做什么的。存在时，这个选择取代关键词 Planner 的读/写猜测，
    // 并把调用方的验收标准带进步骤。
    const responsibility = rawResponsibility as DispatchResponsibility | undefined;
    const dispatchCriteria = readDispatchCriteria(trigger.payload?.acceptanceCriteria);
    // The pre-check throws when the objective or the brief carries an
    // external-action cue, and only the branch for a request that declares
    // nothing ever reads its result. A declared responsibility builds its own
    // read-only or reversible-write step and cannot express an external action,
    // so it must not be refused by the keyword guess: "book" inside "workbooks"
    // and "pay" inside "payment" failed real dispatches this way.
    // 预检查在目标或简报带有外部动作线索时会抛错，而只有未声明职责的请求所在的分支才会
    // 读取它的结果。已声明的职责构建自己的只读或可逆写入步骤，无法表达外部动作，因此不得
    // 被关键词猜测拒绝："workbooks" 里的 "book" 与 "payment" 里的 "pay" 就这样让真实的
    // 派发失败过。
    const deterministicPlanner = responsibility === undefined
      && options.forcePlanner !== true
      && shouldUseDeterministicPlanner(query, workerBrief);
    if (responsibility !== undefined) {
      const writePaths = (trigger.payload?.writePaths ?? undefined) === undefined
        ? undefined
        : Array.isArray(trigger.payload?.writePaths)
          ? (trigger.payload?.writePaths as unknown[]).filter((item): item is string => typeof item === "string")
          : undefined;
      plan = buildResponsibilityPlan({
        query,
        responsibility,
        executorId: selectedId,
        ...(dispatchCriteria === undefined ? {} : { acceptanceCriteria: dispatchCriteria }),
        ...(writePaths === undefined ? {} : { writePaths }),
      });
    } else if (planner === undefined || deterministicPlanner) {
      plan = buildFallbackPlan(query, new Set(routableAgents.map((agent) => agent.id)), recalledMemories);
    } else {
      const started = Date.now();
      try {
        plan = await planner.plan({
          query,
          recalledMemories,
          availableAgents: planningAgents(routableAgents),
          ...(workerBrief === undefined ? {} : { workerBrief }),
        });
      } finally {
        await recordUsage(dataDirectory, planner.takeUsage?.() ?? {
          source: "planner",
          durationMs: Math.max(0, Date.now() - started),
        });
      }
    }
    // The Main Agent's brief wins over the planner's own text. The planner may
    // have composed a different task graph; the brief still describes the task
    // the owner asked for.
    // 主 Agent 的简报优先于 planner 自己的文本。planner 可能组成了不同的任务图；
    // 简报描述的仍是所有者请求的任务。
    if (workerBrief !== undefined) plan = { ...plan, steps: attachMainAgentBrief(plan.steps, workerBrief) };
  } catch (error: unknown) {
    // A planner that throws would otherwise leave the Run in `planning` with
    // nothing to pick it up: the queue only claims `queued`, and the owner
    // would see a frozen task forever. Close it honestly instead.
    // Planner 抛错时若不处理，Run 会永远留在 `planning` 且无人接手：队列只认 `queued`，
    // 所有者会看到一个永久冻结的任务。这里诚实地关闭它。
    await runtime.failRun(run.id, `planning failed: ${error instanceof Error ? error.message : String(error)}`);
    throw error;
  }
  const workerDescriptors = describeWorkers(agents, workerStatuses);
  const routedPlan = assignWorkersPerStep(plan, routed.decision, workerDescriptors);
  const sourceWorkspace = options.sourceWorkspace === undefined ? undefined : canonicalPath(options.sourceWorkspace);
  const executablePlan = sourceWorkspace === undefined
    ? routedPlan.plan
    : {
        ...routedPlan.plan,
        steps: routedPlan.plan.steps.map((step) => step.risk === "reversible_write"
          ? {
              ...step,
              sourceWorkspace,
              scopes: [{ domain: "files" as const, resource: sourceWorkspace, access: "write" as const }],
            }
          : step),
      };
  // Each step's executor is journaled with its reason: a multi-agent plan is
  // only auditable if the owner can see why each worker got its step.
  // 每个步骤的执行者连同原因一起写入 Journal：只有当所有者能看到每个 Worker 为何拿到
  // 它那一步时，多 Agent 计划才是可审计的。
  await recorder.recordStepAssignments(run.id, routedPlan.assignments);
  try {
    await runtime.attachPlan(run.id, executablePlan);
  } catch (error: unknown) {
    // A plan the Kernel rejects must close its Run: the queue only claims
    // `queued` work, so a Run left in `planning` would freeze forever. The
    // planner-error path above closes its Run for the same reason.
    // Kernel 拒绝的计划必须关闭它的 Run：队列只领取 `queued` 工作，留在 `planning` 的
    // Run 会永远冻结。上面的 Planner 错误路径也出于同样理由关闭 Run。
    await runtime.failRun(run.id, `planning failed: ${error instanceof Error ? error.message : String(error)}`);
    throw error;
  }

  const registry = options.agents ?? await createConfiguredAgentRegistry(agents, {
    dataDirectory,
    workspacePath,
    failureCatalog,
  });
  const result = await executeClaimingRun(journal, runtime, run.id, registry, options.signal);
  const candidates = result.status === "completed"
    ? await processMemorySafely(memory, result.run.id, dataDirectory, journal, options.memorySignal)
    : [];
  // The dispatch path reads this back to the Main Agent; a run that paused for
  // an approval or a review still has a durable answer worth handing over.
  // 派发路径把这条答复交回主 Agent；即使 Run 因审批或复核暂停，持久答复仍值得交回。
  const runResult = await readRunResult(journal, result.run.id).catch(() => undefined);
  return {
    ...toQueryResult(runtime, result, candidates.length),
    assignments: routedPlan.assignments,
    ...(runResult === undefined ? {} : { result: runResult }),
    routing: {
      selectedAgentId: selectedId,
      source: routed.decision.source,
      usedMemoryIds: routed.decision.usedMemoryIds,
    },
  };
}

/**
 * The Main Agent's acceptance criteria, bounded and cleaned. A malformed value
 * is treated as absent rather than crashing the run; dispatch_task already
 * validates its own input.
 * 主 Agent 的验收标准，去噪并有界。畸形的值按缺失处理而不是让 Run 崩溃；dispatch_task
 * 已经校验过自己的输入。
 */
function readDispatchCriteria(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const criteria = value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
    .slice(0, 12);
  return criteria.length === 0 ? undefined : criteria;
}

/**
 * Executes a run while holding a claim.
 *
 * The queue consumer claims before it executes; these direct paths (a query,
 * an approval) must too, or "running without a claim" would stop meaning
 * "the executor died" and orphan recovery would start requeueing runs that
 * are executing right now. A claim held here for the length of one execution
 * keeps the invariant single: running ⟹ someone alive owns it.
 *
 * 在持有领取的情况下执行 Run。
 *
 * 队列消费者先领取再执行；这些直连路径（一次查询、一次批准）也必须如此，否则
 * "运行中且无领取"就不再意味着"执行者死了"，孤儿恢复会开始把正在执行的 Run 重新
 * 入队。在这里为一次执行的时长持有领取，让不变式保持单一：运行中 ⟹ 有活着的所有者。
 */
async function executeClaimingRun(
  journal: JournalStore,
  runtime: CloneRuntime,
  runId: string,
  registry: AgentRegistry,
  callerSignal?: AbortSignal,
): Promise<DispatchResult> {
  const ownerId = `direct-${process.pid}-${randomUUID().slice(0, 8)}`;
  const leaseMs = 10 * 60_000;
  const controller = new AbortController();
  // A caller that stops waiting aborts the run it started. The lease-renewal
  // controller below is this function's own; forwarding keeps one abort path.
  // 停止等待的调用方中止它启动的 Run。下面的租约续期 controller 属于本函数自身；转发让
  // abort 只有一条路径。
  const forwardAbort = (): void => controller.abort(callerSignal?.reason);
  if (callerSignal?.aborted === true) forwardAbort();
  else callerSignal?.addEventListener("abort", forwardAbort, { once: true });
  let ownsClaim = false;
  if (journal.claimRun !== undefined) {
    const claim = await journal.claimRun({ runId, ownerId, leaseMs });
    if (claim === undefined) {
      await runtime.refresh();
      const run = runtime.getRun(runId);
      return { run, status: run.status };
    }
    ownsClaim = true;
  }
  const renew = setInterval(() => {
    if (!ownsClaim) return;
    if (journal.renewClaim === undefined) { controller.abort(); return; }
    void journal.renewClaim({ runId, ownerId, leaseMs }).then(async (renewed) => {
      if (renewed) return;
      // The lease can lapse while the machine sleeps. If nobody else took the
      // claim and the run is still running, re-claiming under the same owner
      // is safe: the attempt count stays and a different owner would make
      // claimRun return undefined. A cancelled run must stay cancelled.
      // 机器休眠时租约可能失效。若没有别的执行者拿走领取且 Run 仍在运行，同一所有者重新
      // 领取是安全的：尝试次数不变，而别的所有者会让 claimRun 返回 undefined。
      // 已取消的 Run 必须保持取消。
      await runtime.refresh().catch(() => undefined);
      const status = runtime.getRun(runId).status;
      if (status !== "running" && status !== "verifying") { controller.abort(); return; }
      const reclaimed = journal.claimRun === undefined ? undefined : await journal.claimRun({ runId, ownerId, leaseMs });
      if (reclaimed === undefined) controller.abort();
    }, () => controller.abort()).catch(() => controller.abort());
  }, 5_000);
  renew.unref();
  try {
    // A competing consumer may have finished between planning and this claim.
    // A lease protects a fresh read; it does not make an old projection current.
    // 其他消费者可能已完成；领取只保护重读，不会自动刷新旧投影。
    await runtime.refresh();
    const run = runtime.getRun(runId);
    if (run.status !== "queued" && run.status !== "waiting_approval") {
      return { run, status: run.status };
    }
    return await runtime.execute(runId, registry, { signal: controller.signal, ...(ownsClaim ? { ownerId } : {}) });
  } finally {
    callerSignal?.removeEventListener("abort", forwardAbort);
    clearInterval(renew);
    await journal.releaseClaim?.({ runId, ownerId })?.catch(() => undefined);
  }
}

function planningAgents(agents: CloneSettings["agents"]): PlanningAgent[] {  return agents
    .filter((agent) => agent.enabled)
    .map((agent) => ({
      id: agent.id,
      providerId: agent.providerId,
      role: agent.role,
      capabilities: workCapabilitiesForRole(agent.role),
    }));
}

export async function approveQueryRun(
  dataDirectory: string,
  runId: string,
  settings?: CloneSettings,
  options: QueryWorkflowOptions = {},
  /**
   * The step the approval was issued for. An approval code is a decision about
   * one step; approving whatever is active let a stale code approve a step it
   * never described.
   * 审批签发时所针对的步骤。审批码是对某一步的决定；放行当前活动步骤，会让一个过期的审批码
   * 批准它从未描述过的步骤。
   */
  expectedStepId?: string,
): Promise<QueryRunResult> {
  const assembly = await createRuntimeAssembly({
    dataDirectory,
    ...(options.workspacePath === undefined ? {} : { workspacePath: options.workspacePath }),
    ...(declaredExecutors(settings) ?? {}),
  });
  try {
    const { runtime, memory, failureCatalog, paths } = assembly;
    const workspacePath = paths.workspacePath;
    const run = runtime.getRun(runId);
    if (run.status !== "waiting_approval" || run.activeStepId === undefined) {
      throw new Error(`Run ${runId} is not waiting for an approval.`);
    }
    if (expectedStepId !== undefined && run.activeStepId !== expectedStepId) {
      throw new Error(`This approval was issued for step ${expectedStepId}, but run ${runId} is waiting on ${run.activeStepId}.`);
    }

    await runtime.grantApproval(run.id, run.activeStepId, "Approved from the local desktop companion.");
    const registry = options.agents ?? await createConfiguredAgentRegistry((settings?.agents ?? defaultWorkerProfiles()), {
        dataDirectory,
        workspacePath,
        failureCatalog,
      });
    const result = await executeClaimingRun(assembly.journal, runtime, run.id, registry);
    const candidates = result.status === "completed"
      ? await processMemorySafely(memory, result.run.id, dataDirectory, assembly.journal)
      : [];
    // An approved run can serve a stated commitment; settling it here is what
    // lets the owner see "met" (or the next occurrence) immediately after
    // approving, instead of on the next maintenance tick.
    // 被批准的 Run 可能服务某条已声明的承诺；在这里结算它，让所有者在批准后立刻看到
    // "已满足"（或下一次周期），而不是等下一次维护扫描。
    await reconcileCommitments(assembly.journal).catch(() => undefined);
    return toQueryResult(runtime, result, candidates.length);
  } finally {
    // Including the error path above: a rejected approval must not leave the
    // database open. 包括上面的错误路径：被拒绝的审批不能把数据库留在打开状态。
    assembly.close();
  }
}

export async function rejectQueryRun(
  dataDirectory: string,
  runId: string,
  settings?: CloneSettings,
  options: QueryWorkflowOptions = {},
): Promise<QueryRunResult> {
  void settings;
  const assembly = await createRuntimeAssembly({
    dataDirectory,
    ...(options.workspacePath === undefined ? {} : { workspacePath: options.workspacePath }),
  });
  try {
    const { runtime } = assembly;
    const run = runtime.getRun(runId);
    if (run.status !== "waiting_approval" || run.activeStepId === undefined) {
      throw new Error(`Run ${runId} is not waiting for an approval.`);
    }
    // A rejected approval is a terminal owner decision, not a pause. failRun
    // journals failed so waiting_approval cannot hang forever.
    // 拒绝审批是所有者的终态决定，不是暂停。failRun 把 failed 记入 Journal，
    // waiting_approval 不能永远挂着。
    await runtime.failRun(run.id, "Rejected by the owner from the local companion.");
    return toQueryResult(runtime, { run: runtime.getRun(run.id), status: "failed" }, 0);
  } finally {
    assembly.close();
  }
}

export async function reviewQueryRun(
  dataDirectory: string,
  runId: string,
  decision: "accept" | "reject",
  options: QueryWorkflowOptions = {},
): Promise<QueryRunResult> {
  const assembly = await createRuntimeAssembly({
    dataDirectory,
    ...(options.workspacePath === undefined ? {} : { workspacePath: options.workspacePath }),
  });
  const ownerId = `review-${process.pid}-${randomUUID().slice(0, 8)}`;
  let ownsClaim = false;
  try {
    if (assembly.journal.claimRun !== undefined) {
      const claim = await assembly.journal.claimRun({ runId, ownerId, leaseMs: 60_000 });
      if (claim === undefined) {
        await assembly.runtime.refresh();
        const run = assembly.runtime.getRun(runId);
        return toQueryResult(assembly.runtime, { run, status: run.status }, 0);
      }
      ownsClaim = true;
    }
    await assembly.runtime.refresh();
    const result = await assembly.runtime.reviewVerification(runId, decision, ownsClaim ? { ownerId } : {});
    const candidates = result.status === "completed"
      ? await processMemorySafely(assembly.memory, result.run.id, dataDirectory, assembly.journal)
      : [];
    await reconcileCommitments(assembly.journal).catch(() => undefined);
    return toQueryResult(assembly.runtime, result, candidates.length);
  } finally {
    if (ownsClaim) await assembly.journal.releaseClaim?.({ runId, ownerId })?.catch(() => undefined);
    assembly.close();
  }
}

export async function cancelQueryRun(
  dataDirectory: string,
  runId: string,
  settings?: CloneSettings,
  options: QueryWorkflowOptions = {},
): Promise<QueryRunResult> {
  const assembly = await createRuntimeAssembly({
    dataDirectory,
    ...(options.workspacePath === undefined ? {} : { workspacePath: options.workspacePath }),
  });
  try {
    const { runtime, failureCatalog, paths } = assembly;
    const workspacePath = paths.workspacePath;
    const registry = options.agents ?? await createConfiguredAgentRegistry((settings?.agents ?? defaultWorkerProfiles()), {
      dataDirectory,
      workspacePath,
      failureCatalog,
    });
    const cancelled = await runtime.cancel(runId, registry);
    return {
      runId: cancelled.id,
      status: "cancelled",
      activeStepId: cancelled.activeStepId,
      subagentsCompleted: runtime.getSubagentsForRun(cancelled.id).filter((subagent) => subagent.status === "completed").length,
      memoryCandidatesProposed: 0,
    };
  } finally {
    assembly.close();
  }
}

function toQueryResult(runtime: CloneRuntime, result: DispatchResult, memoryCandidatesProposed: number): QueryRunResult {
  return {
    runId: result.run.id,
    status: result.status,
    activeStepId: result.run.activeStepId,
    ...(result.status === "failed" && result.run.failureReason !== undefined ? { failureReason: result.run.failureReason } : {}),
    subagentsCompleted: runtime.getSubagentsForRun(result.run.id).filter((subagent) => subagent.status === "completed").length,
    memoryCandidatesProposed,
    ...(result.verification === undefined ? {} : { verification: result.verification }),
  };
}

async function processMemorySafely(
  memory: MemoryPipeline,
  runId: string,
  dataDirectory: string,
  journal: JournalStore,
  signal?: AbortSignal,
): Promise<MemoryCandidate[]> {
  try {
    const candidates = await memory.processNext(runId, signal === undefined ? {} : { signal });
    if (candidates.some((candidate) => isAutoPromotableCandidate(candidate))) {
      const governance = new MemoryGovernance({
        journal,
        store: new MdMemoryStore({ dataDirectory }),
        ...(signal === undefined ? {} : { signal }),
      });
      try {
        await governance.autoPromoteUsefulCandidates();
      } catch (error: unknown) {
        if (!signal?.aborted) {
          logJson("error", "Memory auto-promotion failed; useful candidates remain pending", {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      } finally {
        await governance.close();
      }
    }
    return candidates;
  } catch (error: unknown) {
    // Shutdown ends this wait; the job stays journaled and the next start
    // rebuilds it. Logging an error here would report a cancelled wait as a
    // memory failure.
    // 关停结束了这次等待；任务仍在 Journal 中，下次启动会重建它。这里记录错误会把一次被取消
    // 的等待报成记忆失败。
    if (signal?.aborted) return [];
    logJson("error", "Memory extraction failed; the completed task is unaffected and the job remains pending", {
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}

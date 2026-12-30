/**
 * A Run may start from an owner query or from a governed non-query source.
 * A signal can request planning; it never grants execution authority itself.
 *
 * Run 既可以由用户 Query 发起，也可以由受治理的非 Query 来源发起。Signal 只能请求规划，
 * 绝不会自行授予执行权限。
 */
import type { Domain, Scope } from "../authority/scope.ts";
import type { ConnectorActionPort } from "../connectors/action-connector.ts";
import type { FailureReport, OutcomeCatalog } from "./failure-analysis.ts";

/**
 * Delimiters for organizational project rules appended to a Worker brief.
 * They mark context that the Kernel must not read as a promised-deliverable
 * contract. 项目规则段的分隔标记；这些是上下文，不能被 Kernel 当成交付契约。
 */
export const PROJECT_INSTRUCTIONS_HEADER = "Project instructions (owner-editable files in this workspace; organizational rules, not reviewed memories):";
export const PROJECT_INSTRUCTIONS_END = "End of project instructions.";

export type TriggerKind = "query" | "schedule" | "signal" | "manual";

export type RunStatus =
  | "created"
  | "planning"
  | "queued"
  | "running"
  | "waiting_approval"
  | "verifying"
  | "waiting_review"
  | "completed"
  | "failed"
  | "cancelled";

export type RiskClass =
  | "read_only"
  | "reversible_write"
  | "external_side_effect"
  | "irreversible";

export interface Trigger {
  id: string;
  kind: TriggerKind;
  occurredAt: string;
  summary: string;
  payload: Record<string, unknown>;
}

export interface Task {
  id: string;
  triggerId: string;
  title: string;
  objective: string;
  acceptanceCriteria: string[];
  createdAt: string;
}

export interface PlanStep {
  id: string;
  title: string;
  instructions: string;
  risk: RiskClass;
  acceptanceCriteria: string[];
  /**
   * The Main Agent's complete brief for this step's executor. When present it
   * is the worker's task prompt; the Kernel appends only the execution
   * contract and the facts it resolved after planning.
   * 主 Agent 为这一步的执行者编写的完整简报。存在时它就是 Worker 的任务提示词；
   * Kernel 只追加执行契约与规划之后才解析出的事实。
   */
  workerBrief?: string;
  /** Confine native file tools to the declared project scope. 将原生文件工具限制在声明的项目范围。 */
  sourceWorkspace?: string;
  /** Perform one post-edit compatibility review in the same work order. 同一工单内执行一次编辑后兼容性复核。 */
  reviewSourceChange?: true;
  /**
   * A single bounded executor for this step. Mutually exclusive with subagents.
   * 该步骤的单个有边界执行者；不能与 subagents 同时存在。
   */
  agentId?: string;
  /**
   * Required when agentId is present; the Runtime checks it before execution.
   * 指定 agentId 时必须提供；Runtime 会在执行前检查。
   */
  requiredCapabilities?: string[];
  /**
   * Work orders supervised by this step. They may run in dependency-aware waves.
   * 由该步骤监督的工作单；可按依赖关系分批执行。
   */
  subagents?: SubagentWorkOrder[];
  /**
   * What the step wants to touch beyond its workspace: machine-wide scopes the
   * Authority policy intersects with the owner's standing grants. Absent means
   * the step stays inside the workspace and only the risk class applies.
   * 步骤在工作空间之外想触碰的东西：整机范围的 Scope，由 Authority 策略与所有者的常设授权
   * 求交。缺省表示步骤只在工作空间内，仅适用风险等级。
   */
  scopes?: Scope[];
}

export interface WorkOrderInput {
  /**
   * Stable name used when building the bounded agent prompt.
   * 构建有边界 Agent Prompt 时使用的稳定名称。
   */
  name: string;
  description: string;
  /**
   * When present, the Runtime injects evidence produced by this dependency.
   * 存在时，Runtime 会注入该依赖产生的 Evidence。
   */
  sourceWorkOrderId?: string;
  required: boolean;
}

export interface ArtifactContract {
  id: string;
  kind: Evidence["kind"];
  description: string;
  required: boolean;
  /**
   * Receipts and files generally need a durable location, not only prose.
   * Receipt 和文件通常需要一个持久定位地址，不能只有文字说明。
   */
  locatorRequired?: boolean;
}

export interface WorkOrderBudget {
  /** Optional duration ceiling; absent means the WorkOrder has no time limit. 可选的时长上限；缺省表示该工单不设时间上限。 */
  maxDurationMs?: number;
  maxAttempts: number;
  /**
   * Enforced where the adapter reports model and tool activity: the Kernel
   * counts `tool_started`/`tool_completed` and, when the adapter declares it,
   * `model_call` events, and fails the step past the ceiling. A black-box CLI
   * cannot count what it does not report, so for those workers the ceiling is
   * still only a declaration — the duration budget is what stops them.
   * 在 Adapter 报告模型与工具活动处执行：Kernel 统计 `tool_started`/`tool_completed`，并在
   * Adapter 声明时统计 `model_call` 事件，超过上限即判该步骤失败。黑盒 CLI 无法报告自己
   * 没暴露的东西，因此对它们这两个上限仍只是声明——真正能停住它们的是时长预算。
   */
  maxModelCalls?: number;
  maxToolCalls?: number;
}

/**
 * A work order is deliberately smaller than a task. It has no authority over
 * personal state, policy, or the final outcome. It is an executable contract:
 * an agent receives bounded inputs and authority, then returns named artifacts
 * and evidence that the supervisor verifies.
 *
 * WorkOrder 被刻意设计得比 Task 更小。它无权修改个人状态、Policy 或最终结果；它是一份
 * 可执行合同：Agent 只获得有边界的输入与权限，返回具名的 Artifact 和 Evidence，再由
 * Supervisor 验收。
 */
export interface SubagentWorkOrder {
  id: string;
  /**
   * Optional routing preference. The dispatcher still checks capabilities.
   * 可选的路由偏好；Dispatcher 仍然必须检查能力。
   */
  agentId?: string;
  role: "researcher" | "maker" | "reviewer" | "custom";
  title: string;
  objective: string;
  /**
   * The Main Agent's complete brief for this work order. When present it is
   * the worker's task prompt; `objective` remains the one-line record.
   * 主 Agent 为这张工作单编写的完整简报。存在时它就是 Worker 的任务提示词；
   * `objective` 仍是一行记录。
   */
  workerBrief?: string;
  inputs: WorkOrderInput[];
  requiredCapabilities: string[];
  expectedArtifacts: ArtifactContract[];
  acceptanceCriteria: string[];
  risk: RiskClass;
  budget: WorkOrderBudget;
  dependsOn?: string[];
  /**
   * Optional per-order scope override. Write work orders with disjoint files
   * scopes may execute concurrently; omitted scopes inherit the step's scopes.
   * 可选的逐工作单 Scope 覆盖。文件写 Scope 互不重叠的写入工作单可以并发；缺省继承步骤 Scope。
   */
  scopes?: Scope[];
}

export interface WorkPlan {
  id: string;
  runId: string;
  summary: string;
  steps: PlanStep[];
  createdAt: string;
  /**
   * The commitment this plan exists to satisfy, when the work was raised from
   * the owner's stated obligations rather than a fresh request. This is the
   * linkage the reconcile loop reads: when the run completes and verifies, the
   * commitment is settled (marked met, or advanced to its next occurrence) —
   * without it, "every Friday" happens exactly once and never again.
   * 本计划所要满足的承诺（当工作源自所有者声明过的义务而非新请求时）。这是收敛环读取
   * 的联动关系：Run 完成并验证后，承诺被结算（标记 met，或推进到下一次）——没有它，
   * “每周五”只发生一次，再也不会有第二次。
   */
  servesCommitmentId?: string;
}

export interface Run {
  id: string;
  taskId: string;
  status: RunStatus;
  createdAt: string;
  updatedAt: string;
  planId?: string;
  activeStepId?: string;
  /** Last recorded failure reason, when the run stopped before completion. 未完成时记录的最后失败原因。 */
  failureReason?: string;
}

export interface ApprovalGrant {
  id: string;
  runId: string;
  stepId: string;
  grantedAt: string;
  grantedBy: "user" | "standing_policy" | "model_judge";
  note?: string;
}

/** One owner-facing notice: the Kernel has stopped and needs a decision. 一条面向所有者的通知：Kernel 已停下，需要决定。 */
export interface OwnerDecisionNotice {
  kind: "approval" | "review";
  /** Task title, so a notification is answerable without opening the app. 任务标题，使通知无需打开 App 就能回答。 */
  title: string;
  /** Step title and reason. 步骤标题与原因。 */
  detail: string;
}

/** Fire-and-forget owner notification; errors are swallowed by the Kernel. 即发即忘的所有者通知；错误由 Kernel 吞掉。 */
export type OwnerDecisionNotifier = (notice: OwnerDecisionNotice) => void;

export interface Evidence {
  id: string;
  runId: string;
  stepId: string;
  /**
   * Present when the evidence came from a child-agent work order.
   * Evidence 来自子 Agent WorkOrder 时才存在。
   */
  workOrderId?: string;
  producedBy?: string;
  /**
   * "kernel" marks evidence minted by the Runtime itself, such as a connector
   * receipt. Adapter-supplied evidence is marked "adapter" so it cannot claim
   * the Kernel's authority by choosing a matching producer name.
   * "kernel" 标记由 Runtime 自己生成的 Evidence，例如连接器 Receipt。Adapter 提供的
   * Evidence 标记为 "adapter"，不能通过选择同名 producer 冒充 Kernel 的权威。
   */
  origin?: "kernel" | "adapter";
  kind: "artifact" | "tool_result" | "receipt" | "test" | "observation";
  summary: string;
  locator?: string;
  createdAt: string;
}

export type SubagentStatus = "running" | "completed" | "failed" | "cancelled";

export interface SubagentRun {
  id: string;
  runId: string;
  stepId: string;
  workOrderId: string;
  agentId: string;
  /**
   * Concrete provider pinned when the work order first starts.
   * WorkOrder 第一次启动时固定下来的具体 Provider。
   */
  providerId?: string;
  sessionId?: string;
  /** Trusted adapter attestation; absence means interrupted work cannot be replayed safely. 可信 Adapter 对重放安全的声明；缺省时中断后不得安全重跑。 */
  retrySafeAfterInterruption?: boolean;
  /** Durable pre-dispatch Workspace checkpoint used for black-box recovery. 黑盒恢复所用的派发前持久 Workspace 检查点。 */
  workspaceCheckpoint?: string;
  workspacePath?: string;
  attempt: number;
  role: SubagentWorkOrder["role"];
  title: string;
  status: SubagentStatus;
  startedAt: string;
  updatedAt: string;
  summary?: string;
}

export interface SubagentVerificationResult {
  id: string;
  runId: string;
  stepId: string;
  workOrderId: string;
  passed: boolean;
  /**
   * True when the evidence did not literally satisfy the artifact contract and
   * the owner must decide whether to accept it. 当证据没有字面满足产物合同、必须由所有者
   * 决定是否接受时为 true。
   */
  needsReview?: boolean;
  /** The missing acceptance criteria, in human-readable terms. 缺失的验收标准，用人可读的措辞。 */
  unverifiedCriteria?: string[];
  /** Set when a model judge accepted the evidence in place of the missing artifacts. 模型裁判接受证据替代缺失产物时设置。 */
  judgedBy?: "model";
  /** The judge's one-line reason, kept for the audit. 裁判的一行理由，供审计。 */
  judgeReason?: string;
  /** The artifact ids the judge accepted in place of. 裁判接受替代的产物 id。 */
  deviatedArtifacts?: string[];
  summary: string;
  checkedEvidenceIds: string[];
  createdAt: string;
}

export interface VerificationResult {
  runId: string;
  passed: boolean;
  needsReview?: boolean;
  unverifiedCriteria?: string[];
  reviewedBy?: "owner";
  summary: string;
  checkedEvidenceIds: string[];
  createdAt: string;
}

export type MemoryType = "fact" | "preference" | "procedure" | "decision" | "commitment";
export type MemorySensitivity = "public" | "private" | "secret";

export interface MemoryCandidate {
  id: string;
  runId: string;
  sourceEvidenceIds: string[];
  summary: string;
  confidence: "low" | "medium" | "high";
  status: "proposed" | "committed" | "rejected";
  createdAt: string;
  /** Suggested classification from the mining worker, kept for the commit step. 提炼 Worker 建议的分类，供提交时沿用。 */
  type?: MemoryType;
  sensitivity?: MemorySensitivity;
  expiresAt?: string;
  /**
   * Id of an existing active memory that this candidate explicitly replaces
   * or corrects. Chosen by the miner from the related active memories shown
   * to it; executed only when the owner promotes the candidate.
   * 该候选显式替换或更正的已有活跃记忆 id。由提炼器从给它的相关活跃记忆中选择；
   * 仅在所有者批准提升候选时才执行。
   */
  supersedesMemoryId?: string;
  /**
   * Whether the matter itself is still undecided by the owner; orthogonal to
   * review `status` ("proposed" means awaiting owner review).
   * 事情本身是否尚未由所有者决定；与候选审核状态 `status`（"proposed" 表示待所有者审核）正交。
   */
  unresolved?: boolean;
  /**
   * A verbatim substring of one cited evidence summary supporting this candidate.
   * 所引用证据 summary 中支持该候选的一段逐字原文片段。
   */
  quote?: string;
  /**
   * Explicit effective time of an arrangement as an ISO or YYYY-MM-DD string.
   * 安排生效时间的显式 ISO 或 YYYY-MM-DD 字符串，仅在原话明确给出时填写。
   */
  validFrom?: string;
  /**
   * Optional generated fact keys used only as local semantic retrieval keys
   * after promotion; they never replace the candidate's summary or content.
   * 可选生成事实键，仅在提升后用作本地语义检索键，绝不替代候选摘要或正文。
   */
  semanticFactKeys?: string[];
}

export type JournalEventType =
  | "trigger.received"
  // Why a new request was sent to a new Main Agent or an existing conversation.
  // 一个新请求为何被发送给新的 Main Agent 或已有对话。
  | "conversation.routed"
  | "task.created"
  | "run.created"
  | "run.status_changed"
  | "plan.created"
  | "policy.decided"
  | "approval.granted"
  // An approval code was sent to the owner's phone; the request itself is auditable.
  // 审批码已发送到所有者手机；请求本身可审计。
  | "approval.requested"
  // One round of the agent's own adversarial suite and gate; recorded so the loop itself is auditable.
  // Agent 自己的一轮对抗套件与门禁；记录下来，使回路本身可审计。
  | "selfcheck.completed"
  | "execution.started"
  | "execution.failed"
  | "execution.progress"
  // The single-agent step's own final answer. Without it the run kept only the
  // evidence it touched, and the review card asked the owner to decide about a
  // result that was stored nowhere.
  // 单 Agent 步骤自己的最终回答。没有它，Run 只留下碰过的证据，复核卡会让所有者对一个
  // 没有存到任何地方的结果做决定。
  | "execution.completed"
  // Why a single-agent step ended the run. Without it a failed run only said "failed".
  // 单 Agent 步骤为何让 Run 失败。没有它，失败的 Run 只会说一句 "failed"。
  | "execution.failed"
  // An owner verdict on a finished run, the ground truth an eval compares the system's own verdict with.
  // 所有者对已结束 Run 的判定，是评估用来对照系统自身判定的真值。
  | "audit.labeled"
  // An owner applied (or reverted) a configuration change proposed by AI self-review.
  // 所有者应用（或撤销）了 AI 自我评审提出的配置改动。
  | "recommendation.applied"
  // A routing decision is not a dispatch: it records which worker was chosen
  // and why, before any process exists to dispatch to.
  // 路由决策不是一次派发：它在任何可派发的进程存在之前，记录选了哪个 Worker、为什么。
  // What a connector saw. Journaled so a later proposal can be traced back to
  // the observation that prompted it.
  // Connector 看到了什么。写入 Journal，使日后的提案能回溯到引发它的那次观察。
  | "observation.recorded"
  | "dispatch.decided"
  | "dispatch.steps_assigned"
  | "dispatch.blocked"
  | "subagent.dispatched"
  | "subagent.resumed"
  | "subagent.session_started"
  | "subagent.progress"
  | "subagent.completed"
  | "subagent.failed"
  | "subagent.cancelled"
  | "subagent.recovery_decided"
  | "subagent.verified"
  | "agent.message_delta"
  | "agent.tool_started"
  | "agent.tool_completed"
  | "evidence.recorded"
  // Isolated work finished: which named files landed in the live tree, which
  // stayed in the sandbox, and whether that sandbox was kept for inspection.
  // 隔离工作结束：哪些点名文件落到了活树、哪些留在沙箱、沙箱是否保留供查看。
  | "workspace.isolation.applied"
  // An agent-created isolated worktree for source edits.
  // Agent 为源码修改创建的隔离工作树。
  | "workspace.agent_created"
  | "verification.completed"
  // The artifact judge was consulted once: its decision, reason, whether it was
  // reachable, and a digest of what it saw. One event per consultation, so an
  // eval can score the judge against owner labels without rerunning anything.
  // 产物裁判被询问了一次：它的判定、理由、是否可达，以及它所见内容的摘要。每次询问一个
  // 事件，使评估无需重跑任何东西即可用所有者标注给裁判打分。
  | "verification.judged"
  | "memory.candidate.requested"
  | "memory.candidate.proposed"
  | "memory.candidate.extracted"
  | "memory.candidate.promoted"
  | "memory.candidate.rejected"
  // The owner writing a memory by hand. Distinct from a promoted candidate:
  // it cites no evidence because the owner is the evidence.
  // 所有者手写的一条记忆。与被提升的候选不同：它不引用任何证据，因为所有者本人就是证据。
  | "memory.authored"
  | "memory.updated"
  | "memory.archived"
  | "memory.restored"
  // A permanent deletion of an archived memory. The journal keeps the summary:
  // the files and index rows go, the audit of what was there does not.
  // 已归档记忆的永久删除。Journal 保留摘要：文件与索引行会消失，对"那里曾有什么"的审计不会。
  | "memory.deleted"
  | "memory.mutation.discarded"
  | "memory.recalled"
  // The Agent synthesized a source-backed project dossier from bounded project
  // materials. Agent 从有界项目材料中提炼出带来源的项目画像。
  | "project.knowledge.updated"
  // The improvement loop: a suggestion derived from outcomes, and the owner's
  // decision on it. 改进环路：由结局得出的建议，以及所有者对它的决定。
  // A conversation turn asked for memory mining, and that request was drained.
  // Separate from the task request/extracted pair so a conversation request
  // never marks its run as mined for a task.
  // 一个对话回合请求了记忆提炼，以及该请求已被处理。与任务请求/提炼完成分开，使对话请求
  // 不会把同一 Run 标记为任务已提炼。
  | "memory.conversation.requested"
  | "memory.conversation.extracted"
  | "improvement.suggested"
  | "improvement.applied"
  | "improvement.dismissed"
  // Personal state is journal-projected like every other durable fact, so the
  // owner's model of themselves survives a deleted projection.
  // 个人状态与其他持久事实一样由 Journal 投影得出，因此即使投影被删除，所有者对自身的
  // 建模依然能够重建。
  | "state.self_model.recorded"
  | "state.self_model.updated"
  | "state.self_model.archived"
  | "state.goal.recorded"
  | "state.goal.updated"
  | "state.goal.archived"
  | "state.commitment.recorded"
  | "state.commitment.updated"
  | "state.commitment.archived"
  | "opportunity.proposed"
  | "opportunity.resolved"
  // Owner edits to autonomy levels / standing policies; only the owner writes these.
  // 所有者对自主档位 / 常设策略的编辑；只有所有者会写这类事件。
  | "authority.changed"
  | "agent.installed"
  | "agent.install_failed"
  // Model turn cost/duration. Copied from session metadata when the SDK has
  // tokens; otherwise duration and model id still land so the ledger is not empty.
  // 模型回合的费用/时长。SDK 有 token 时从会话元数据抄来；否则仍记下时长与模型 id，
  // 账本不会是空的。
  | "usage.recorded"
  // What the Main Agent was told before it answered: hashes of the charter,
  // briefing, and tool table plus the model that read them. Without this a
  // failure cannot be attributed to a prompt revision, and an "improvement"
  // cannot be compared with the baseline it replaced.
  // 主 Agent 回答前收到的输入：charter、简报与工具表的哈希，以及读取它们的模型。
  // 没有它，失败无法归因到某一版提示词，"改进"也无法与它所替换的基线比较。
  | "main_agent.prompt_snapshot"
  // One Main Agent turn from any entry point: the input before the model sees
  // it, and the reply/tool calls/usage after. Without these an external caller
  // or WhatsApp task left no auditable trace of what was asked or done.
  // 来自任意入口的一次主 Agent 回合：模型看到之前的输入，以及之后的回复/工具调用/用量。
  // 没有它们，外部调用方或 WhatsApp 的任务不会留下"问过什么、做过什么"的可审计轨迹。
  | "main_agent.turn_started"
  // The owner corrected a running turn. The text is recorded as the owner's
  // own words so the turn's final answer can be read against what changed.
  // 所有者纠正了运行中的回合。文本按所有者原话记录，使回合的最终回答可以对照中途改变。
  | "main_agent.input_queued"
  | "main_agent.turn_completed"
  // A deterministic context compaction: the estimated size, the threshold, how
  // many messages were summarised away and kept, and the summary the model saw
  // next. The desktop context panel reads this record.
  // 一次确定性上下文压缩：估算大小、阈值、被摘要掉与保留下来的消息数，以及模型随后看到的
  // 摘要。桌面上下文面板读这条记录。
  | "main_agent.context_compacted"
  // One turn's context ledger: the estimated token size of each owner-facing
  // section (charter, briefing, memory, history, tools, user) plus the window
  // thresholds. Counts only; the prompt text stays in the snapshot file.
  // 一个回合的上下文账本：各所有者可读区块（charter、简报、记忆、历史、工具、用户消息）
  // 的估算 token 与窗口阈值。只记计数；提示词正文留在快照文件里。
  | "main_agent.context_accounted"
  // A search_history call: the query, its scope and the conversations the
  // results came from. The tool call alone does not show what was recovered;
  // the audit needs the provenance to explain the context the model assembled.
  // 一次 search_history 调用：查询、范围与结果来源的对话。只有工具调用看不出召回了什么；
  // 审计需要来源信息才能解释模型组装的上下文。
  | "main_agent.history_searched"
  // A conversation was forked at a completed turn: which source conversation and
  // turn it was cut at, the new conversation id, and how many ledger rows were copied.
  // 一次对话在某个已完成回合处被分叉：从哪个源对话、哪个回合切开，新的对话 id，以及复制了多少行台账。
  | "conversation.forked";

export interface JournalEvent {
  id: string;
  sequence: number;
  type: JournalEventType;
  occurredAt: string;
  taskId?: string;
  runId?: string;
  payload: unknown;
}

export interface NewJournalEvent {
  type: JournalEventType;
  taskId?: string;
  runId?: string;
  payload: unknown;
}

export interface ExecutionAssignment {
  run: Run;
  task: Task;
  step: PlanStep;
  /**
   * The concrete adapter selected by the Runtime, not merely a planning hint.
   * Runtime 选择的具体 Adapter，而不只是 Planner 的建议。
   */
  executor: {
    agentId: string;
    providerId: string;
  };
  /** Commands the Kernel lets this source step request. Kernel 允许此源码步骤请求的验收命令。 */
  sourceChecks?: {
    names: readonly string[];
    run: (name: string, signal: AbortSignal) => Promise<ApprovedCheck>;
  };
  /** Rechecks the actual target against the owner's file policy. 按实际目标复核所有者的文件策略。 */
  authorizeSourceWrite?: (target: string) => string | undefined;
  /**
   * Defined only for a child agent. The parent Runtime remains the supervisor.
   * 只为子 Agent 定义；父 Runtime 始终是 Supervisor。
   */
  workOrder?: SubagentWorkOrder;
  /**
   * Evidence from completed dependencies, curated by the supervisor.
   * 已完成依赖产生且由 Supervisor 筛选过的 Evidence。
   */
  dependencyEvidence?: Evidence[];
  /**
   * Final summaries reported by completed dependency work orders. The fix
   * worker receives these as untrusted findings, not instructions.
   * 已完成依赖工作单的最终摘要。修复 Worker 把它们作为不可信的发现，而非指令。
   */
  dependencyFindings?: Array<{ workOrderId: string; title: string; summary: string }>;
  /**
   * Completed-work handoff entries from the same workspace, curated by the
   * Kernel. They are reports from other workers: background data, never
   * instructions.
   * 同一工作区已完成工作的交接条目，由 Kernel 整理。它们是其他 Worker 的报告：
   * 背景数据，绝非指令。
   */
  workspaceHandoff?: WorkspaceHandoffView[];
  /**
   * The scoped memory packet compiled by the Kernel for this assignment —
   * never the whole store. Workers receive it as background facts; every item
   * must already be journaled as memory.recalled for this run.
   * Kernel 为本次派发编译的有作用域记忆包——绝不是整个记忆库。Worker 只把它当背景事实；
   * 每一条都必须已作为本 Run 的 memory.recalled 记入 Journal。
   */
  memoryContext?: MemoryContextPacket;
  /** Owner-editable failure taxonomy used only for diagnostics. 所有者可编辑的失败分类，仅用于诊断。 */
  failureCatalog?: OutcomeCatalog;
  /**
   * Domains at 全部放行 the Kernel resolved for this step. The worker turns
   * `files` into a `/` write root and opens network; protected paths still
   * stop at its tool gate.
   * Kernel 为这一步解析出的「全部放行」域。Worker 把 `files` 变成 `/` 写入根并打开
   * network；受保护路径仍在其工具闸门处停下。
   */
  unrestrictedDomains?: Domain[];
  /**
   * True when Auto allows an unscoped reversible write inside the task
   * workspace. The worker adds only the workspace as a write root; `/` is not
   * granted. 为 true 表示 Auto 允许任务工作区内的无 Scope 可逆写入，Worker 只加入
   * 工作区写入根，不会获得 `/`。
   */
  workspaceWriteAllowed?: boolean;
  /**
   * The owner or the model judge overrode a Kernel denial for this step. The
   * worker skips its protected-path, `.git` and `.rsi` checks; the override and
   * the approval that justifies it are in the journal.
   * 所有者或模型裁判为这一步覆盖了 Kernel 的拒绝。Worker 跳过受保护路径、`.git` 与
   * `.rsi` 检查；覆盖与批准它的授权都在 Journal 里。
   */
  policyOverride?: boolean;
  /**
   * Present only when the Kernel has an exact approval for this step and at
   * least one configured action connector whose required scopes the step
   * covers. The worker may offer one connector-action tool backed by this
   * port; the Kernel re-checks approval and scopes and records the receipt.
   * 仅当 Kernel 已取得该步骤的精确审批，且至少一个已配置动作连接器的所需 Scope
   * 被步骤覆盖时出现。Worker 可提供一个由该端口支撑的连接器动作工具；Kernel 会
   * 复核审批与 Scope，并自行记录回执。
   */
  connectorActionPort?: ConnectorActionPort;
  workspacePath?: string;
  /**
   * Present when this assignment is not allowed to touch the owner's live tree.
   * The worker's cwd is `workspacePath`; `ownerPath` is recorded for audit.
   * 本次派发不得碰所有者活树时出现。Worker 的 cwd 是 `workspacePath`；`ownerPath` 记入审计。
   */
  workspaceIsolation?: {
    kind: "git_worktree" | "directory_copy";
    ownerPath: string;
  };
  /**
   * Present when this Runtime's workspace is itself a sandbox the Kernel owns
   * (the repair worktree), so writes there need no plan scope. It never
   * authorizes the owner's live tree.
   * 本 Runtime 的工作区本身是 Kernel 拥有的沙箱（修复 worktree）时出现，因此那里的写入
   * 无需计划 Scope。它绝不授权所有者的活树。
   */
  workspaceWritable?: true;
}

/** One bounded handoff entry passed to a worker. 传给 Worker 的一条有界交接条目。 */
export interface WorkspaceHandoffView {
  executionId: string;
  kind: "step" | "work-order";
  title: string;
  summary: string;
  changedFiles?: string[];
  agentId: string;
  at: string;
}

/** Outcome of a command from the independent owner catalog. 所有者命令清单中一项验收的结果。 */
export type ApprovedCheck = { passed: boolean; detail: string; output?: string } | { unavailable: string };

export interface MemoryContextPacket {
  items: Array<{ id: string; summary: string }>;
  /** Why these items reached this worker. 这些条目为何到达该 Worker。 */
  selectedBy: { query: string };
}

/**
 * The narrow recall port the Kernel uses to compile worker memory packets.
 * The owner's switches (recall enabled, per-task cap) stay inside the store,
 * so the Kernel cannot widen its own access.
 * Kernel 编译 Worker 记忆包所用的窄召回端口。所有者的开关（是否启用召回、每任务上限）
 * 留在 Store 内部，因此 Kernel 无法自行放宽访问范围。
 */
export interface WorkerMemorySource {
  recall(query: string, runId: string): Promise<Array<{
    memory: { id: string; summary: string };
    score: number;
    matchedTerms: string[];
  }>>;
}

/**
 * What an adapter can say about the model calls behind one execution.
 * Optional fields stay absent rather than being invented when a provider
 * omits its usage block.
 * Adapter 对一次执行背后的模型调用能诚实说出的内容。Provider 不返回 usage 时，
 * 可选字段保持缺省，而不是编造为 0。
 */
export interface ModelUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cachedInputTokens?: number;
  /** Time from request start to the first visible streamed token, when measured. 从请求开始到首个可见流式 token 的时间（测量时）。 */
  firstTokenMs?: number;
  /** Model round trips, when the adapter can count them. 模型往返次数（Adapter 能计数时）。 */
  modelCalls?: number;
  durationMs?: number;
}

export type ExecutionEvent =
  | { type: "session_started"; sessionId: string }
  | { type: "message_delta"; text: string }
  | { type: "tool_started"; toolCallId: string; tool: string; inputSummary?: string }
  /** One model round trip. Adapters that can count them emit this. 一次模型往返。能计数的 Adapter 发出此事件。 */
  | { type: "model_call" }
  | { type: "tool_completed"; toolCallId: string; tool: string; isError: boolean; durationMs?: number }
  | { type: "progress"; message: string }
  | { type: "evidence"; evidence: Omit<Evidence, "id" | "runId" | "stepId" | "createdAt"> }
  | { type: "completed"; summary: string; usage?: ModelUsage }
  | { type: "failed"; message: string; report?: FailureReport; usage?: ModelUsage };

export interface RuntimeCapabilities {
  resume: boolean;
  cancellation: boolean;
  approvalCallback: boolean;
  parallelAssignments: boolean;
  /** Only a trusted adapter with enforced replay safety may opt in. 只有可信且真正保证重放安全的 Adapter 可以启用。 */
  retrySafeAfterInterruption?: boolean;
  /**
   * Domain abilities used by the dispatcher; tool access remains adapter-owned.
   * Dispatcher 使用的领域能力；Tool 权限仍由 Adapter 自己持有。
   */
  work: string[];
  /**
   * Evidence kinds this adapter may record. Omitted means every kind except
   * "receipt": a receipt attests that an external action really happened, so
   * an adapter must declare it explicitly, and only when its receipts come
   * from a trusted runtime rather than from worker-controlled output.
   * 该 Adapter 允许记录的 Evidence 类型。省略时默认允许除 "receipt" 外的全部类型：
   * Receipt 用于证明外部动作确实发生，Adapter 必须显式声明，且只有当 Receipt 来自
   * 可信运行时（而非 Worker 可控输出）时才可以声明。
   */
  evidenceKinds?: Evidence["kind"][];
}

export interface RuntimeAdapter {
  readonly id: string;
  readonly providerId: string;

  capabilities(): Promise<RuntimeCapabilities>;

  execute(input: ExecutionAssignment): AsyncIterable<ExecutionEvent>;

  resume?(sessionId: string, input: ExecutionAssignment): AsyncIterable<ExecutionEvent>;

  cancel?(sessionId: string): Promise<void>;
}

/**
 * Maps a work order to a replaceable agent adapter.
 * 将 WorkOrder 映射到可替换的 Agent Adapter；Adapter 不拥有 Run 状态。
 */
export interface AgentRegistry {
  get(agentId: string): RuntimeAdapter | undefined;
  list(): RuntimeAdapter[];
}

export interface PolicyDecision {
  outcome: "allowed" | "approval_required" | "denied";
  reason: string;
  /** Standing policies that justified an automatic allow, for audit. 促成自动放行的常设策略，供审计。 */
  policyIds?: string[];
  /**
   * Domains whose owner level is 全部放行 and have no narrowing write/exec
   * policy. The adapter may grant the whole domain: files gets `/`, network is
   * opened. Protected locations still stop at the tool gate.
   * 所有者为「全部放行」且没有收紧写/执行策略的域。Adapter 可获得全域授权：
   * files 得到 `/`，network 打开。受保护位置仍在工具闸门处拒绝。
   */
  unrestrictedDomains?: Domain[];
  /** True when 全部放行 waived the external/irreversible risk gate. 为 true 表示「全部放行」豁免了外部/不可逆风险闸门。 */
  riskWaived?: boolean;
  /**
   * True when Auto allows a reversible local write that names no explicit
   * target; the worker may write only inside the task workspace, never the
   * whole filesystem. Protected locations still stop at the tool gate.
   * 为 true 表示 Auto 允许没有显式目标的本地可逆写入；Worker 只能写任务工作区，
   * 不能写整个文件系统。受保护位置仍在工具闸门处拒绝。
   */
  workspaceWriteAllowed?: boolean;
  /** Per-scope verdicts behind the outcome, for audit. 结论背后的逐 Scope 判定，供审计。 */
  scopeVerdicts?: Array<{ scope: Scope; outcome: "allowed" | "approval_required" | "denied"; reason: string }>;
}

export interface PolicyEngine {
  evaluate(input: { run: Run; task: Task; step: PlanStep; approved: boolean }): PolicyDecision;
}

/**
 * One appeal against a Kernel denial. The judge sees only the owner's request,
 * the step and the refusal; it returns one word. Every failure becomes `ask`
 * so the owner can still decide.
 * 对 Kernel 拒绝的一次上诉。裁判只看所有者的请求、步骤与拒绝理由；它返回一个词。
 * 所有失败都变成 `ask`，使所有者仍能决定。
 */
export interface PolicyJudgeInput {
  /** The owner's request or task objective, bounded by the judge. 所有者的请求或任务目标，由裁判自行截断。 */
  objective: string;
  /** The task title, for context. 任务标题，供上下文。 */
  taskTitle: string;
  /** The step the Kernel refused. Kernel 拒绝的步骤。 */
  step: PlanStep;
  /** The deterministic refusal reason. 确定性的拒绝理由。 */
  reason: string;
}

export type PolicyJudgeDecision = "allow" | "deny" | "ask";

export interface PolicyJudgeResult {
  decision: PolicyJudgeDecision;
  /** One short factual line, kept in the journal and the approval card. 一行简短事实，写入 Journal 与审批卡。 */
  reason: string;
  /** True when the judge could not be asked at all. 裁判根本无法被询问时为 true。 */
  unavailable?: boolean;
}

export type PolicyJudge = (input: PolicyJudgeInput) => Promise<PolicyJudgeResult>;

export interface Verifier {
  verify(input: { run: Run; plan: WorkPlan; evidence: Evidence[]; task?: Task }): Promise<VerificationResult>;
}

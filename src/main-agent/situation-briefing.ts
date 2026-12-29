import { compileSituation, projectPersonalState } from "../state/state-projector.ts";
import type { Situation } from "../state/personal-state.ts";
import { renderObservationsAsFacts, type ConnectorReadResult } from "../connectors/connector.ts";
import { sweepConnectors } from "../connectors/connector-registry.ts";
import {
  buildActionConnectorRegistry,
  readActionConnectorSecrets,
  readActionConnectorSettings,
} from "../connectors/action-connector-registry.ts";
import type { ConnectorActionDescriptor } from "../connectors/action-connector.ts";
import type { JournalEvent } from "../core/contracts.ts";
import type { JournalStore } from "../core/journal.ts";
import { knownOwnerFolders, renderKnownFolders, type KnownFolder } from "./known-folders.ts";

/**
 * Compiles what the Main Agent should know before it answers anything.
 *
 * Without this the agent starts every turn blind: it holds four tools and no
 * idea that a commitment is overdue, that a goal exists, or that a note
 * changed this morning. It could only ever react to what the owner typed,
 * which is the difference between a chat window and a twin.
 *
 * The briefing is compiled fresh each time and never cached. A stale reading
 * would let the agent reason about a world that has already moved on, and the
 * owner would have no way to tell which turn was stale.
 *
 * 编译 Main Agent 在回答任何问题之前应当知道的东西。
 *
 * 没有它，Agent 每一轮都是盲的：它握着四个工具，却不知道某项承诺已经逾期、某个目标存在、
 * 或某份笔记今早刚变过。它只能对所有者打出来的字做反应——而这正是聊天窗口与分身之间的
 * 区别。
 *
 * 简报每次重新编译，从不缓存。过期的读数会让 Agent 基于一个已经改变的世界推理，而所有者
 * 无从分辨哪一轮用的是旧数据。
 */

export interface BriefingInput {
  journal: JournalStore;
  /**
   * Journal events already loaded by the caller (the companion server's shared
   * incremental view). When present the briefing does not read the whole store
   * again; the caller is responsible for the snapshot being current.
   * 调用方已经加载好的 journal 事件（companion server 的共享增量视图）。提供时简报不再
   * 重读整个 Store；快照的新鲜度由调用方保证。
   */
  events?: readonly JournalEvent[];
  dataDirectory: string;
  workspacePath: string;
  now?: string;
  /** How far ahead counts as "due soon". 多久之内算"即将到期"。 */
  dueSoonHours?: number;
  /** Skip connector reads when only state is needed. 只需要状态时跳过 Connector 读取。 */
  includeObservations?: boolean;
  maxObservations?: number;
  /**
   * The owner's current request. A folder named in it becomes part of the
   * remembered set for this turn, so "work文件夹" is understood immediately
   * rather than one turn late.
   * 所有者当前的请求。其中点名的文件夹在本回合就进入记忆集合，因此"work文件夹"
   * 立即被理解，而不是晚一个回合。
   */
  query?: string;
  /** Home-directory seam for tests. 测试用的 home 切口。 */
  home?: string;
  /**
   * Render the learned-folder block into `text`. Defaults to true. The per-turn
   * Main Agent prompt passes false: the folders are delivered by the tools that
   * use them, and a list the turn does not touch should not ride along. The
   * `folders` field is always computed, so a caller that renders the list
   * itself loses nothing.
   * 是否把已知文件夹块渲染进 `text`，默认 true。主 Agent 的每回合提示词传 false：文件夹
   * 由真正使用它的工具投递，与本次请求无关的列表不该跟着走。`folders` 始终计算，自行
   * 渲染列表的调用方不会丢失数据。
   */
  includeFolders?: boolean;
  /**
   * The conversation this turn belongs to. Recent background work is resolved
   * through trigger → task → run and filtered to this conversation, so a turn
   * never continues another task's run. Omit it only for a caller that renders
   * an app-wide view (the Settings API); the per-turn prompt always passes it.
   * 本回合所属的对话。最近完成的后台工作通过 trigger → task → run 解析并过滤到本对话，
   * 因此一个回合不会去续做另一个任务的后台工作。只有渲染全应用视图的调用方（设置页 API）
   * 才省略；每回合提示词始终传入。
   */
  conversationId?: string;
}

export interface Briefing {
  situation: Situation;
  observations: readonly ConnectorReadResult[];
  /** Folders the twin learned from the owner's past requests. 分身从所有者过去请求中学到的文件夹。 */
  folders: readonly KnownFolder[];
  /** The text injected into the agent's context. 注入 Agent 上下文的文本。 */
  text: string;
}

export async function compileBriefing(input: BriefingInput): Promise<Briefing> {
  const now = input.now ?? new Date().toISOString();
  const events = input.events ?? await input.journal.list();
  const state = projectPersonalState(events);
  const situation = compileSituation(state, {
    now,
    ...(input.dueSoonHours === undefined ? {} : { dueSoonHours: input.dueSoonHours }),
  });

  const observations = input.includeObservations === false
    ? []
    : (await sweepConnectors({
      dataDirectory: input.dataDirectory,
      workspacePath: input.workspacePath,
      journal: input.journal,
      limitPerConnector: input.maxObservations ?? 10,
    })).results;
  const actionConnectors = await readActionConnectorSettings(input.dataDirectory)
    .then(async (settings) => buildActionConnectorRegistry(
      settings,
      process.env,
      await readActionConnectorSecrets(input.dataDirectory),
    )?.list() ?? [])
    .catch(() => [] as readonly ConnectorActionDescriptor[]);

  // Folders are learned, not configured: the persisted turn ledger is the
  // source, so the twin knows where the owner works after the first request
  // that names a folder, and keeps knowing after a restart. The list is
  // computed every time; only its rendering into the per-turn text is gated.
  // 文件夹是学到的，不是配置的：来源是持久化的回合台账，因此所有者第一次点名文件夹后
  // 分身就知道它在哪里工作，重启后仍然知道。列表每次都会计算；只有它是否渲染进每回合
  // 文本受开关控制。
  const folders = await knownOwnerFolders(input.dataDirectory, {
    ...(input.query === undefined ? {} : { query: input.query }),
    ...(input.home === undefined ? {} : { home: input.home }),
    now,
    events,
  }).catch(() => [] as KnownFolder[]);
  const folderText = input.includeFolders === false ? "" : renderKnownFolders(folders);

  return {
    situation,
    observations,
    folders,
    text: `${renderBriefing(situation, observations)}${renderActionConnectors(actionConnectors)}${folderText.length === 0 ? "" : `\n\n${folderText}`}${renderRecentWork(events, now, input.conversationId)}`,
  };
}

/**
 * Renders configured governed action connectors as facts the Main Agent can
 * plan around. The worker still needs an approved external step and the
 * Kernel still re-checks scopes and records the receipt.
 * 把已配置的受治理动作连接器渲染成主 Agent 可以据此规划的事实。Worker 仍需要已批准的外部
 * 步骤，Kernel 仍会复核 Scope 并记录回执。
 */
export function renderActionConnectors(actions: readonly ConnectorActionDescriptor[]): string {
  if (actions.length === 0) return "";
  const lines = actions.map((action) => {
    const scopes = action.requiredScopes
      .map((scope) => `${scope.domain}:${scope.resource}:${scope.access}`)
      .join(", ");
    const description = action.description.replace(/\s+/g, " ").trim();
    return `- ${action.connectorId}/${action.action} — ${description} (risk ${action.risk}; required scope ${scopes})`;
  });
  return `\n\nConfigured governed action connectors (propose an external_side_effect step with a normal worker capability and the matching scope; exact owner approval is required):\n${lines.join("\n")}`;
}

/**
 * Renders the briefing as facts. Observations come from outside and are framed
 * as quoted data, because a note the twin merely read must never be able to
 * instruct it.
 * 把简报渲染成事实。观察来自外部并被框定为被引用的数据，因为分身只是"读到"的一条笔记，
 * 绝不能获得指挥它的能力。
 */
export function renderBriefing(situation: Situation, observations: readonly ConnectorReadResult[]): string {
  const sections: string[] = [];

  if (situation.activeGoals.length > 0) {
    sections.push([
      "Active goals:",
      ...situation.activeGoals.slice(0, 8).map((goal) => `- ${goal.title}`),
    ].join("\n"));
  }

  if (situation.overdueCommitments.length > 0) {
    sections.push([
      "Overdue commitments (raise these before proposing new work):",
      ...situation.overdueCommitments.slice(0, 8).map((item) => `- ${item.title} (was due ${item.dueAt})`),
    ].join("\n"));
  }

  if (situation.dueSoonCommitments.length > 0) {
    sections.push([
      "Due soon:",
      ...situation.dueSoonCommitments.slice(0, 8).map((item) => `- ${item.title} (due ${item.dueAt})`),
    ].join("\n"));
  }

  if (situation.selfModel.length > 0) {
    sections.push([
      "Owner's stated preferences and boundaries:",
      ...situation.selfModel.slice(0, 8).map((entry) => `- [${entry.category}] ${entry.statement}`),
    ].join("\n"));
  }

  for (const result of observations) {
    const rendered = renderObservationsAsFacts(result, 8);
    if (rendered.length > 0) sections.push(rendered);
  }

  if (sections.length === 0) {
    return "Current situation: nothing recorded yet. No goals, commitments, or observations exist.";
  }
  return [`Current situation as of ${situation.observedAt}:`, ...sections].join("\n\n");
}

/**
 * Background work that finished recently, as history the Main Agent may know
 * about but must not act on.
 *
 * Without this the twin answers every turn as if nothing had run since the
 * owner last typed: a task completed ten minutes ago, with evidence, and the
 * agent still asks whether it should start. Reads only terminal status events,
 * and the header says these are history, not tasks: a failed run left in the
 * list is not an invitation to retry it.
 *
 * 最近完成的后台工作，作为主 Agent 可以知道、但不得据以行动的历史。
 *
 * 没有这一段，分身每一轮都像自上次输入后什么都没发生过：任务十分钟前已完成、带着证据，
 * 而 Agent 还在问要不要开始。这里只读终态事件，标题写明这是历史而不是任务：列表里的一条
 * 失败 Run 不是重试邀请。
 *
 * The list is resolved to the conversation that dispatched each run. A run
 * started from another task is not this turn's continuation candidate, and an
 * owner's "继续" must resolve inside the conversation they typed it in.
 * 列表按派发每个 Run 的对话解析。另一个任务发起的 Run 不是本回合的续做候选；所有者的
 * "继续"必须在他们输入它的那个对话里解析。
 */
function renderRecentWork(
  events: readonly { type: string; taskId?: string; runId?: string; occurredAt: string; payload: unknown }[],
  now: string,
  conversationId?: string,
): string {
  const since = Date.parse(now) - 24 * 3600 * 1000;
  const tasks = new Map<string, string>();
  const plans = new Map<string, string>();
  const evidence = new Map<string, number>();
  const triggerConversation = new Map<string, string>();
  const taskTrigger = new Map<string, string>();
  const terminal = new Map<string, { status: string; at: string; taskId?: string; reason?: string }>();
  for (const event of events) {
    const payload = (event.payload ?? {}) as Record<string, unknown>;
    if (event.type === "trigger.received" && typeof payload.id === "string") {
      const inner = (payload.payload ?? {}) as Record<string, unknown>;
      if (typeof inner.conversationId === "string") triggerConversation.set(payload.id, inner.conversationId);
    }
    if (event.type === "task.created" && typeof payload.id === "string") {
      if (typeof payload.title === "string") tasks.set(payload.id, payload.title);
      if (typeof payload.triggerId === "string") taskTrigger.set(payload.id, payload.triggerId);
    }
    if (event.runId === undefined) continue;
    if (event.type === "plan.created" && typeof payload.summary === "string") plans.set(event.runId, payload.summary);
    if (event.type === "evidence.recorded") evidence.set(event.runId, (evidence.get(event.runId) ?? 0) + 1);
    if (event.type === "execution.failed" && typeof payload.message === "string") {
      terminal.set(event.runId, {
        status: "failed",
        at: event.occurredAt,
        ...(event.taskId === undefined ? {} : { taskId: event.taskId }),
        reason: payload.message.slice(0, 160),
      });
    }
    if (event.type === "run.status_changed" && typeof payload.status === "string"
      && ["completed", "failed", "cancelled", "waiting_review"].includes(payload.status)) {
      const previous = terminal.get(event.runId);
      const runTaskId = event.taskId ?? previous?.taskId;
      terminal.set(event.runId, {
        status: payload.status,
        at: event.occurredAt,
        ...(runTaskId === undefined ? {} : { taskId: runTaskId }),
        ...(typeof payload.reason === "string" ? { reason: payload.reason.slice(0, 160) } : previous?.reason === undefined ? {} : { reason: previous.reason }),
      });
    }
  }
  const conversationOf = (taskId: string | undefined): string | undefined => {
    const triggerId = taskId === undefined ? undefined : taskTrigger.get(taskId);
    return triggerId === undefined ? undefined : triggerConversation.get(triggerId);
  };
  const recent = [...terminal.entries()]
    .filter(([, value]) => Date.parse(value.at) >= since)
    .filter(([, value]) => conversationId === undefined || conversationOf(value.taskId) === conversationId)
    .sort((left, right) => right[1].at.localeCompare(left[1].at))
    .slice(0, 5);
  if (recent.length === 0) return "";
  const lines = recent.map(([runId, value]) => {
    const title = plans.get(runId) ?? tasks.get(runId) ?? "unnamed work";
    const count = evidence.get(runId) ?? 0;
    return `- ${value.status}: ${title} (run ${runId.slice(0, 8)}, ${count} evidence item(s))${value.reason ? ` — ${value.reason}` : ""}`;
  });
  const header = conversationId === undefined
    ? "Recently finished background work (history, not tasks — do not start or retry any of it unless the owner asks):"
    : "Recently finished background work in this conversation (history, not tasks — do not start or retry any of it unless the owner asks):";
  return `\n\n${header}\n${lines.join("\n")}`;
}

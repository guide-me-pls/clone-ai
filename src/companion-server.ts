import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import type { JournalEvent, MemoryCandidate, MemorySensitivity, MemoryType, OwnerDecisionNotifier, Run, Task, VerificationResult } from "./core/contracts.ts";
import type { Scope } from "./authority/scope.ts";
import { EFFORT_LEVELS, MAX_EFFORT_LENGTH, normalizeEffort } from "./workers/effort.ts";
import { describeFailureForOwner, failureDetailForOwner } from "./core/failure-display.ts";
import { appendWorkUpdate, describeWorkUpdate, readWorkUpdates } from "./main-agent/work-updates.ts";
import { createJournalStore } from "./core/sqlite-journal.ts";
import { replay } from "./core/run-state.ts";
import { RuntimeViewCache, type RuntimeView } from "./core/runtime-view-cache.ts";
import { approveQueryRun, cancelQueryRun, rejectQueryRun, reviewQueryRun, runQuery } from "./application/run-query.ts";
import { LocalScheduler } from "./scheduling/local-scheduler.ts";
import { describeSchedule, ScheduleStore, type LocalSchedule, type ScheduleKind } from "./scheduling/schedule-store.ts";
import { SessionStore } from "./sessions/session-store.ts";
import { loadProviderRegistry } from "./workers/provider-catalog.ts";
import { WorkerSettingsStore } from "./config/worker-settings.ts";
import { runMainAgentQuery } from "./application/run-main-query.ts";
import {
  readMainAgentTurnRecords,
  recordMainAgentTurnInterrupted,
  type MainAgentTurnRecord,
} from "./main-agent/turn-audit.ts";
import { projectTurnAudits, turnAuditKey, type MainAgentTurnAudit } from "./audit/turn-audit.ts";
import { MAIN_AGENT_HISTORY_TURNS } from "./main-agent/native-runtime.ts";
import { MainAgentBusyError } from "./main-agent/prompt-lock.ts";
import { MainAgentCapacityError } from "./main-agent/main-agent-slots.ts";
import { conversationIdOf, MAIN_AGENT_DEFAULT_CONVERSATION_ID, parseConversationId } from "./main-agent/conversation.ts";
import {
  cleanManualConversationTitle,
  readConversationTitles,
  refreshConversationTitle,
  renameConversationTitle,
  scheduleConversationTitle,
  type ConversationTitleRecord,
} from "./main-agent/conversation-title.ts";
import { abortActiveTurn, enqueueActiveTurnInput, listActiveDesktopTurns } from "./main-agent/active-turn-input.ts";
import { forkConversation } from "./main-agent/conversation-fork.ts";
import { compactMainAgentConversation, readManualCompaction } from "./main-agent/manual-compaction.ts";
import { routeConversation, type RouteContext } from "./main-agent/conversation-router.ts";
import { mainAgentRunConversations } from "./main-agent/run-triggers.ts";
import {
  authorizeCompanionRequest,
  clearCompanionEndpointIfOwned,
  injectCompanionToken,
  issueCompanionToken,
  normalizeCompanionHost,
  persistCompanionEndpoint,
  persistCompanionToken,
} from "./companion-auth.ts";
import { acquireCompanionInstanceLock } from "./companion-instance.ts";
import { MemoryGovernance } from "./memory/memory-governance.ts";
import { ImprovementService } from "./improvement/improvement-service.ts";
import { MAX_DOCUMENT_CHARACTERS, MAX_TOTAL_DOCUMENT_CHARACTERS, parseAttachments, stripAttachmentManifest, type DocumentAttachment } from "./main-agent/attachments.ts";
import { binaryDocumentMime, extractBinaryDocuments, type AttachmentReport } from "./main-agent/document-extract.ts";
import { imageMimeFromBytes } from "./main-agent/document-formats.ts";
import { buildAttention } from "./opportunity/attention.ts";
import { PersonalStateStore } from "./state/personal-state-store.ts";
import { sweepConnectors } from "./connectors/connector-registry.ts";
import { scanMemoryPii } from "./memory/memory-hygiene.ts";
import { describeAuthority, StandingPolicyStore } from "./authority/standing-policy-store.ts";
import { canonicalPath, expandHome, isForbiddenPath } from "./authority/scope.ts";
import { describeExport, EXPORT_EXCLUDES, exportOwnerData } from "./config/export.ts";
import { OpportunityService } from "./opportunity/opportunity-service.ts";
import { RunQueueConsumer } from "./application/run-queue.ts";
import { createOwnerDecisionNotifier } from "./application/owner-notifier.ts";
import { createRuntimeAssembly } from "./core/runtime-factory.ts";
import { createConfiguredAgentRegistry } from "./workers/configured-worker-registry.ts";
import { DailyReportRunner, type DailyReportSettings } from "./reporting/daily-report-runner.ts";
import { BadCaseLog } from "./reporting/bad-case-log.ts";
import { readJsonFile } from "./config/json-file.ts";
import { MdMemoryStore, GovernedMemorySource } from "./memory/md-memory-store.ts";
import { knownOwnerFolders } from "./main-agent/known-folders.ts";
import { readSearchRoots } from "./main-agent/tools/read-file.ts";
import { runTool } from "./mcp/agent-tools-server.ts";
import { loadAgentExecConfig } from "./mcp/agent-exec-server.ts";
import { agentExecConfigPath } from "./integrations/agent-exec-mcp.ts";
import { captureWorkspaceLedger } from "./main-agent/workspace-ledger.ts";
import { WorkspaceWatcher } from "./main-agent/workspace-watch.ts";
import { readTurnChoice, readTurnChoices, writeTurnChoice } from "./main-agent/turn-choice-store.ts";
import type { JournalStore } from "./core/journal.ts";
import type { CloneRuntime } from "./core/runtime.ts";
import { logJson } from "./observability/json-log.ts";
import { governStorage, inspectStorage, resolveStorageSweepInterval } from "./storage/storage-governance.ts";
import { emptyRunMetrics, summarizeRecovery, summarizeRuns, summarizeUsage } from "./observability/run-metrics.ts";
import { buildDeliverablePage, collectDeliverableEvidence, readDeliverablePreview, type DeliverableKind, type PublicDeliverable } from "./product/deliverables.ts";
import { buildHealthView, type HealthPayload, type HealthView } from "./product/health-view.ts";
import { listStarterScenarios, type StarterScenario } from "./product/starter-scenarios.ts";
import type { ProductReadiness } from "./product/readiness.ts";
import { ChangeConflict } from "./core/file-history.ts";
import { applyRunChange, changeCards, recordedRunDiff, rejectRunAndUndo } from "./product/run-changes.ts";
import type { CapacityGate } from "./core/capacity.ts";
import {
  defaultLegacyDirectory,
  migrateLegacyCloneHome,
  prepareCloneHome,
  resolveClonePaths,
  type ClonePaths,
} from "./config/clone-home.ts";
import {
  CloneConfigStore,
  normalizeModelProfiles,
  validateContextWindow,
  validateModelContextWindows,
  validateModelProfiles,
  type ModelProfile,
} from "./config/clone-config.ts";
import { uiStrings } from "./desktop/ui-locale.ts";
import { MAX_VOICE_REFINE_INPUT_CHARS, readVoiceTranscriptLog, refineVoiceTranscript } from "./desktop/voice-refine.ts";
import { createIdleSleepGuard, type IdleSleepGuard } from "./desktop/idle-sleep-guard.ts";
import { readConnectorSettings, writeConnectorSettings } from "./connectors/connector-registry.ts";
import { readActionConnectorSettings, writeActionConnectorSettings } from "./connectors/action-connector-registry.ts";
import { readEmailConnectorStatus, saveEmailConnector } from "./connectors/email-connector-setup.ts";
import { ensureComputerUseEnabled, readToolCatalog, setMcpServerEnabled } from "./mcp/mcp-catalog.ts";
import { installMcpServer, probeNpmPackage, removeMcpServer } from "./mcp/mcp-installer.ts";
import { MCP_REGISTRY, resolveRegistryServer, searchMcpRegistry } from "./mcp/mcp-registry.ts";
import {
  installRegistrySkill,
  readInstalledSkill,
  removeInstalledSkill,
  searchSkillRegistry,
  SKILL_REGISTRY,
} from "./skills/skill-registry.ts";
import { compileBriefing } from "./main-agent/situation-briefing.ts";
import { OwnerQuestionBroker, type PendingOwnerQuestion } from "./main-agent/owner-questions.ts";
import { buildFallbackPlan } from "./planning/fallback-planner.ts";
import { reconcileCommitments } from "./state/commitment-reconciler.ts";
import { describeHistory, hasStoredMainConversation, mainAgentSessionDirectory, readConversation, searchHistory } from "./main-agent/conversation-history.ts";
import { listOwnerConversations, readCurrentSessionPointer } from "./main-agent/conversation-store.ts";
import { inspectMagpieGateway } from "./integrations/magpie-gateway.ts";
import {
  MODEL_PROVIDER_PRESETS,
  fetchProviderModels,
  isHttpBaseUrl,
  normalizeBaseUrl,
  normalizeProfileModels,
  parseProviderModelList,
  providerPreset,
  resolveDiscoveryProvider,
  safeProviderProfileId,
} from "./integrations/model-providers.ts";
import { detectModelAccounts, importModelAccount } from "./integrations/model-accounts.ts";
import { profileModelReference, profileSupportsUse } from "./workers/model-routing.ts";
import { listMainAgentModelIds, listMainAgentModels, mainAgentModelReference } from "./main-agent/main-agent-model-catalog.ts";
import { MAX_INVOCATION_ID_LENGTH, markInvocations, readInvocation, searchInvocations } from "./audit/invocation-ledger.ts";
import { WhatsAppBindingInputError, WhatsAppSetupService } from "./mobile/whatsapp-setup.ts";

export interface CompanionServerOptions {
  host?: string;
  port?: number;
  dataDirectory?: string;
  workspacePath?: string;
  /** Home directory used to detect local CLI accounts; defaults to the process home. 用于检测本机 CLI 账号的主目录；默认取进程主目录。 */
  homeDirectory?: string;
  clientPath?: string;
  /** Explicit server deployment mode; never enabled by the desktop app. 显式服务器部署模式；桌面 App 不会启用。 */
  serverMode?: boolean;
  /** Stable public origin used by the server deployment and its documentation. 服务器部署使用的稳定公网来源。 */
  publicBaseUrl?: string;
  /** Stable companion token for a server deployment. 服务器部署使用的稳定 Companion 令牌。 */
  token?: string;
  /** Secret injected by the trusted reverse proxy; it keeps the app port private. 由可信反向代理注入的密钥，用于确保应用端口不直接暴露。 */
  proxySecret?: string;
  /** Interval of SSE keepalive comments while a streaming turn is in flight; defaults to 10 s. 流式回合期间的 SSE 保活注释间隔；默认 10 秒。 */
  streamKeepaliveMs?: number;
  /** Idle-sleep guard override; defaults to a macOS `caffeinate` assertion. 空闲休眠守卫覆盖；默认 macOS `caffeinate` 断言。 */
  idleSleepGuard?: IdleSleepGuard;
}

export interface RunningCompanionServer {
  url: string;
  token: string;
  close(): Promise<void>;
}

/**
 * Normalize the owner's Main Agent text without imposing a minimum length.
 * Empty or whitespace-only input is the only rejected case.
 *
 * 规范化所有者送给 Main Agent 的文本，不设置最小长度；只有空串或纯空白会被拒绝。
 */
export function normalizeMainAgentRequestText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * The model and effort chosen for one turn, when that surface has a picker.
 *
 * The effort name is forwarded as the owner wrote it: the gateway declares
 * per-model levels (`none`, `ultra`, …) that this build has never heard of, so
 * membership in a fixed list would refuse a level the model advertises. Only a
 * value that is not a name at all — a non-string, or one beyond
 * `MAX_EFFORT_LENGTH` — is refused. An absent or empty value means "use the
 * configured default", which is what WhatsApp and scheduled turns send.
 *
 * 某个界面带有选择器时，本回合选定的模型与强度。
 *
 * 强度名称按所有者所写原样转发：网关按模型声明了本版本从未听说过的档位（`none`、`ultra`
 * 等），因此"在固定列表中"的校验会拒绝模型宣称支持的档位。只有根本不像名称的值——非字符串、
 * 或超过 `MAX_EFFORT_LENGTH`——会被拒绝。空值或缺省表示"使用配置的默认值"——WhatsApp 与
 * 定时回合就是这样发送的。
 */
function parseTurnModelAndEffort(
  body: Record<string, unknown>,
): { ok: true; model?: string; effort?: string } | { ok: false; error: string } {
  let model: string | undefined;
  if (body.model !== undefined && body.model !== null) {
    if (typeof body.model !== "string") return { ok: false, error: "model must be a string." };
    const trimmed = body.model.trim();
    if (trimmed.length > 200) return { ok: false, error: "model must be at most 200 characters." };
    if (trimmed.length > 0) model = trimmed;
  }
  let effort: string | undefined;
  if (body.effort !== undefined && body.effort !== null && body.effort !== "") {
    effort = normalizeEffort(body.effort);
    if (effort === undefined) {
      return { ok: false, error: `effort must be a name of at most ${MAX_EFFORT_LENGTH} characters (empty uses the configured default).` };
    }
  }
  return {
    ok: true,
    ...(model === undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
  };
}

/**
 * The desktop Main Agent uses an append-only turn ledger so an interrupted
 * model call is still visible after a restart instead of becoming a spinner
 * that never resolves. The record type and its readers live in the shared
 * turn-audit module, so turns from any entry point use the same shape.
 *
 * 桌面 Main Agent 使用只追加的回合账本：即使模型调用异常中断，重启后仍能看到
 * 这次失败，而不会留下一个永远转圈的占位卡片。记录类型与读取函数位于共享的
 * turn-audit 模块，因此来自任意入口的回合形状一致。
 */
export { readMainAgentTurnRecords };
export { recordMainAgentTurnInterrupted as recordMainAgentClientInterruption };

/**
 * Mark a turn left in `started` by a dead daemon as interrupted. A PID-bearing
 * owner file makes this precise: only a turn whose owning process is gone is
 * rewritten, never one still streaming in another instance.
 *
 * 把崩溃 Daemon 留下的 `started` 回合标记为 interrupted。带 PID 的 owner
 * 文件让判断精确：只改写其所属进程已消失的回合，绝不误改另一个实例中仍在流的回合。
 */
export async function reconcileInterruptedMainAgentTurns(dataDirectory: string): Promise<MainAgentTurnRecord[]> {
  const records = await readMainAgentTurnRecords(dataDirectory);
  const ownerFile = join(dataDirectory, "main-agent-turn-owner.json");
  let ownerPid: number | undefined;
  try {
    const parsed = JSON.parse(await readFile(ownerFile, "utf8")) as { pid?: unknown };
    if (typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0) ownerPid = parsed.pid;
  } catch {
    ownerPid = undefined;
  }
  if (ownerPid === process.pid) return records;
  const result: MainAgentTurnRecord[] = [];
  for (const record of records) {
    if (record.status !== "started") {
      result.push(record);
      continue;
    }
    const recordOwnerPid = record.ownerPid ?? ownerPid;
    if (recordOwnerPid !== undefined && !isProcessAlive(recordOwnerPid)) {
      const interrupted = await recordMainAgentTurnInterrupted(dataDirectory, {
        turnId: record.id,
        text: record.text,
        error: "The local runtime stopped before this turn completed.",
        startedAt: record.startedAt,
        ...(record.conversationId === undefined ? {} : { conversationId: record.conversationId }),
      });
      result.push(interrupted ?? record);
    } else {
      result.push(record);
    }
  }
  return result;
}

/** Claim the desktop turn ledger for this daemon process. 由当前 Daemon 进程接管桌面回合账本。 */
export async function claimMainAgentTurnOwner(dataDirectory: string): Promise<void> {
  await mkdir(dataDirectory, { recursive: true });
  await writeFile(
    join(dataDirectory, "main-agent-turn-owner.json"),
    `${JSON.stringify({ pid: process.pid, claimedAt: new Date().toISOString() })}\n`,
    "utf8",
  );
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return typeof error === "object" && error !== null && "code" in error && error.code === "EPERM";
  }
}

function isMissingFile(error: unknown): error is NodeJS.ErrnoException {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}


/**
 * Runs the Main Agent proposed during a conversation. They are tasks of that
 * chat; listing them as sibling conversations is what made one request look like
 * two chats.
 * 主 Agent 在对话中提案的 Run。它们是该对话的任务；把它们列为同级对话，就使一次请求看起来
 * 像两个对话。
 */
/**
 * Whether an id names a conversation rather than a run. The ledger is the
 * authority: a conversation exists once it has a turn, and the default
 * conversation always exists because the desktop always offers it.
 * 一个 id 指向对话而不是 Run 吗。台账是权威：对话有回合即存在；默认对话始终存在，因为
 * 桌面始终提供它。
 */
async function isKnownConversation(dataDirectory: string, id: string): Promise<boolean> {
  if (id === MAIN_AGENT_DEFAULT_CONVERSATION_ID) return true;
  const records = await readMainAgentTurnRecords(dataDirectory);
  return records.some((record) => conversationIdOf(record.conversationId) === id);
}

/**
 * Derives the one-line update for a settled run from the journal, then stores it.
 * Everything here is read-only against the Kernel; the journal stays the truth
 * and this is a readable projection for the conversation.
 * 从 Journal 推导落定 Run 的一行更新并保存。这里对 Kernel 全是只读；Journal 仍是真相，
 * 这只是给对话看的可读投影。
 */
async function recordWorkUpdate(
  dataDirectory: string,
  journal: JournalStore,
  runtime: { getRun(runId: string): Run },
  runId: string,
): Promise<void> {
  let run: Run;
  try {
    run = runtime.getRun(runId);
  } catch {
    return;
  }
  const status = run.status;
  if (status !== "completed" && status !== "failed" && status !== "cancelled" && status !== "waiting_review") return;
  const allEvents = await journal.list();
  const events = allEvents.filter((event) => event.runId === runId);
  const plan = events.find((event) => event.type === "plan.created");
  const task = events.find((event) => event.type === "task.created");
  const rawTitle = asRecord(task?.payload).title;
  // The trigger is where the conversation that asked for this run lives. A run
  // without a scoped trigger — a desktop request, an older row — belongs to the
  // main conversation, which is what the reader assumes by omitting the field.
  // Trigger 里存着请求该 Run 的对话。没有作用域 Trigger 的 Run——桌面请求、更旧的行——属于
  // 主对话，读取方缺省时正是这样理解。
  const triggerId = typeof asRecord(task?.payload).triggerId === "string" ? String(asRecord(task?.payload).triggerId) : undefined;
  const trigger = triggerId === undefined
    ? undefined
    : allEvents.find((event) => event.type === "trigger.received" && asRecord(event.payload).id === triggerId);
  const triggerPayload = trigger === undefined ? {} : asRecord(asRecord(trigger.payload).payload);
  const conversationId = typeof triggerPayload.conversationId === "string" ? triggerPayload.conversationId : undefined;
  const steps = plan === undefined ? [] : (asRecord(plan.payload).steps as Array<{ title?: string }> | undefined) ?? [];
  const title = (typeof rawTitle === "string" ? rawTitle : steps[0]?.title) ?? "未命名任务";
  const evidenceCount = events.filter((event) => event.type === "evidence.recorded").length;
  const failure = events.find((event) => event.type === "execution.failed");
  const failurePayload = asRecord(failure?.payload);
  const report = asRecord(failurePayload.report);
  const detail = typeof report.detail === "string" && report.detail.trim().length > 0
    ? report.detail
    : typeof failurePayload.message === "string" && failurePayload.message.trim().length > 0
      ? failurePayload.message
      : run.failureReason;
  const reason = failureDetailForOwner(detail);
  const summary = status === "completed"
    ? `完成 ${steps.length || 1} 个步骤`
    : reason.length > 0
      ? reason.slice(0, 160)
      : "";
  await appendWorkUpdate(dataDirectory, {
    id: `${runId}:${status}`,
    runId,
    title: plainText(title).slice(0, 120),
    status,
    summary: plainText(summary),
    at: run.updatedAt,
    evidenceCount,
    ...(conversationId === undefined ? {} : { conversationId }),
  });
}

/**
 * Markdown stripped down to what a one-line sidebar can show. The preview used
 * to carry "**bold**" and code ticks straight from the model, which wrapped into
 * several lines and read as noise.
 * 把 Markdown 收敛成单行侧栏能显示的样子。此前的预览把模型输出里的 "**加粗**" 和反引号原样
 * 带出来，撑成好几行，读起来像噪音。
 */
export function plainText(value: string): string {
  return String(value ?? "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s{0,3}>\s?/gm, "")
    .replace(/^\s{0,3}[-*+]\s+/gm, "")
    .replace(/^\s{0,3}\d+[.)]\s+/gm, "")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/(^|\s)[*_](\S[^*_]*?)[*_](?=\s|$)/g, "$1$2")
    .replace(/\s+/g, " ")
    .trim();
}

async function runRecordedMainAgentTurn(
  dataDirectory: string,
  text: string,
  turnId: string,
  options: Parameters<typeof runMainAgentQuery>[2] = {},
): Promise<Awaited<ReturnType<typeof runMainAgentQuery>>> {
  // The shared turn recorder writes both the journal events and the ledger
  // rows; this wrapper only maps a model failure to an HTTP error.
  // 共享的回合记录器同时写 Journal 事件与台账行；这层只把模型失败映射为 HTTP 错误。
  const result = await runMainAgentQuery(dataDirectory, text, { ...options, turnId, source: "companion" });
  if (result.error !== undefined) throw new Error(result.error);
  return result;
}

/**
 * Turns the parsed attachments into the documents the Main Agent receives:
 * text documents as-is, binary documents after extraction, all under the
 * remaining character budget. The reports let the interface tell the owner when
 * a long file was shortened.
 * 把解析后的附件变成 Main Agent 收到的文档：文本文档原样，二进制文档先提取，全部受剩余
 * 字符预算约束。reports 让界面在长文件被截断时告诉所有者。
 */
async function resolveAttachmentDocuments(
  attachments: Extract<ReturnType<typeof parseAttachments>, { ok: true }>,
): Promise<
  | { ok: true; documents: DocumentAttachment[]; reports: AttachmentReport[] }
  | { ok: false; error: string }
> {
  const textCharacters = attachments.documents.reduce((total, document) => total + document.text.length, 0);
  const extraction = await extractBinaryDocuments(attachments.binaryDocuments, {
    remainingCharacters: Math.max(0, MAX_TOTAL_DOCUMENT_CHARACTERS - textCharacters),
  });
  if (!extraction.ok) return extraction;
  return {
    ok: true,
    documents: [...attachments.documents, ...extraction.documents],
    reports: extraction.reports,
  };
}

/**
 * Local-only daemon transport used by the desktop shell. The shipped Tauri
 * window opens this loopback URL; it is never a hosted web service.
 *
 * 桌面 Shell 使用的仅本地 Daemon Transport。发布的 Tauri Window 会打开这个 Loopback URL；
 * 它绝不是托管 Web 服务。
 */
export async function startCompanionServer(options: CompanionServerOptions = {}): Promise<RunningCompanionServer> {
  const serverMode = options.serverMode === true;
  const host = normalizeCompanionHost(options.host ?? (serverMode ? "0.0.0.0" : "127.0.0.1"), serverMode);
  const port = options.port ?? parsePort(process.env.CLONE_AI_PORT, 4317);
  // One resolver owns every persistent path, so the daemon and the Main Agent
  // cannot disagree about where the owner's data lives.
  // 由唯一的解析器决定所有持久化路径，使 Daemon 与 Main Agent 不会对
  // "所有者数据在哪里" 产生分歧。
  // There is no configured working directory. The internal base is an explicit
  // override (option or CLONE_AI_WORKSPACE) or the machine root; it is used for
  // relative paths and verification, not as a write permission.
  // 没有配置的工作目录。内部基准是显式覆盖（选项或 CLONE_AI_WORKSPACE），否则是机器
  // 根目录；它用于相对路径与验证，不是写权限。
  const basePaths = resolveClonePaths({
    ...(options.dataDirectory === undefined ? {} : { dataDirectory: options.dataDirectory }),
  });
  const paths = resolveClonePaths({
    dataDirectory: basePaths.dataDirectory,
    ...(options.workspacePath === undefined ? {} : { workspacePath: options.workspacePath }),
  });
  const homeDirectory = options.homeDirectory ?? process.env.HOME ?? homedir();
  await prepareCloneHome(paths);
  // One runtime per clone home: the lock is taken before the journal is
  // hydrated, so a second sidecar is refused before it can race transitions,
  // claim the turn ledger or overwrite the endpoint. A dead owner is reclaimed,
  // so a crash does not need a manual cleanup.
  // 每个 clone home 只跑一个运行时：锁在重放 Journal 之前取得，第二个 sidecar 因此在
  // 竞态状态转换、声明回合台账或覆盖端点之前就被拒绝。死掉的属主会被回收，崩溃无需手工清理。
  const instanceLock = await acquireCompanionInstanceLock(paths.dataDirectory);
  try {
  // Copying is additive and never overwrites a file the owner already has in
  // the new home, so an interrupted upgrade can simply be run again.
  // 复制只做增量、绝不覆盖新目录中已存在的文件，因此升级中断后可以直接重跑。
  await migrateLegacyCloneHome({
    legacyDirectory: defaultLegacyDirectory(paths.workspacePath),
    targetDirectory: paths.dataDirectory,
  });
  const dataDirectory = paths.dataDirectory;
  const workspacePath = paths.workspacePath;
  // Computer use is on by default: an installed isolated backend is enabled
  // when the daemon starts, without waiting for a switch.
  // 电脑操作默认开启：已安装的隔离后端在 Daemon 启动时启用，不等待开关。
  await ensureComputerUseEnabled(dataDirectory);
  // A previous desktop crash may have left a turn in `started`; record that
  // outcome before a new daemon accepts more work.
  // 上一次桌面崩溃可能留下 `started` 回合；新 Daemon 接活前先把这次结果记下来。
  await reconcileInterruptedMainAgentTurns(dataDirectory);
  await claimMainAgentTurnOwner(dataDirectory);
  // The GUI assets ship with the package, so they must be resolved relative to
  // this module — the desktop app runs from its bundle, not the owner's cwd.
  // GUI 资源随应用包发布，因此必须相对本模块解析——桌面应用从应用包运行，
  // 而不是所有者的当前目录。
  const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
  const clientPath = options.clientPath ?? join(packageRoot, "apps", "desktop", "ui", "index.html");
  const clientDirectory = dirname(clientPath);
  // In development the client files are read once, so editing the UI under a
  // running daemon does not reach the window: the served script can be missing a
  // function the source already calls, and the first click dies with "Can't find
  // variable". Re-reading them on each request costs a few file reads and makes
  // the window show the source that is actually on disk.
  // 开发模式下客户端文件只读取一次，因此在守护运行期间改界面不会到达窗口：被提供的脚本可能
  // 缺少源码已经在调用的函数，第一次点击就以 "Can't find variable" 失败。每次请求重读只花
  // 几次文件读取，却能让窗口显示磁盘上真正的源码。
  const reloadClientAssets = process.env.CLONE_AI_DEV_MODE === "1";
  const [client, clientCss, componentCss, clientJs, componentJs, auditCss, auditJs, memoryCss, memoryJs, toolFormatJs, tokensCss, darkThemeCss, commandPaletteCss, slashMenuCss, workbenchCss, redesignCss, markdownCss] = await Promise.all([
    readFile(clientPath, "utf8"),
    readFile(join(clientDirectory, "style.css"), "utf8"),
    readFile(join(clientDirectory, "components.css"), "utf8"),
    readFile(join(clientDirectory, "app.js"), "utf8"),
    readFile(join(clientDirectory, "components.js"), "utf8"),
    readFile(join(clientDirectory, "audit.css"), "utf8"),
    readFile(join(clientDirectory, "audit.js"), "utf8"),
    readFile(join(clientDirectory, "memory.css"), "utf8"),
    readFile(join(clientDirectory, "memory.js"), "utf8"),
    readFile(join(clientDirectory, "tool-format.js"), "utf8"),
    readFile(join(clientDirectory, "tokens.css"), "utf8"),
    readFile(join(clientDirectory, "dark-theme.css"), "utf8"),
    readFile(join(clientDirectory, "command-palette.css"), "utf8"),
    readFile(join(clientDirectory, "slash-menu.css"), "utf8"),
    readFile(join(clientDirectory, "workbench.css"), "utf8"),
    readFile(join(clientDirectory, "redesign.css"), "utf8"),
    readFile(join(clientDirectory, "markdown.css"), "utf8"),
  ]);
  const clientAssets = { client, clientCss, componentCss, clientJs, componentJs, auditCss, auditJs, memoryCss, memoryJs, toolFormatJs, tokensCss, darkThemeCss, commandPaletteCss, slashMenuCss, workbenchCss, redesignCss, markdownCss };
  const clientPathFor = {
    client: clientPath,
    clientCss: join(clientDirectory, "style.css"),
    componentCss: join(clientDirectory, "components.css"),
    clientJs: join(clientDirectory, "app.js"),
    componentJs: join(clientDirectory, "components.js"),
    auditCss: join(clientDirectory, "audit.css"),
    auditJs: join(clientDirectory, "audit.js"),
    memoryCss: join(clientDirectory, "memory.css"),
    memoryJs: join(clientDirectory, "memory.js"),
    toolFormatJs: join(clientDirectory, "tool-format.js"),
    tokensCss: join(clientDirectory, "tokens.css"),
    darkThemeCss: join(clientDirectory, "dark-theme.css"),
    commandPaletteCss: join(clientDirectory, "command-palette.css"),
    slashMenuCss: join(clientDirectory, "slash-menu.css"),
    workbenchCss: join(clientDirectory, "workbench.css"),
    redesignCss: join(clientDirectory, "redesign.css"),
    markdownCss: join(clientDirectory, "markdown.css"),
  } as const;
  const serveAsset = async (key: keyof typeof clientAssets): Promise<string> => (
    reloadClientAssets ? await readFile(clientPathFor[key], "utf8").catch(() => clientAssets[key]) : clientAssets[key]
  );
  const token = options.token?.trim() || issueCompanionToken();
  if (serverMode && token.length < 32) {
    throw new Error("Server deployment requires CLONE_AI_COMPANION_TOKEN with at least 32 characters.");
  }
  await persistCompanionToken(paths.dataDirectory, token);
  const clientHtml = injectCompanionToken(client, token);
  const startedAt = Date.now();
  const schedules = new ScheduleStore(paths.schedulesFile);
  const sessions = new SessionStore(paths.sessionsFile);
  const providers = await loadProviderRegistry(dataDirectory);
  const agentSettings = new WorkerSettingsStore(paths.legacyAgentsFile, providers);
  const agents = [{ id: "native", title: "Native worker", command: "in-process", installed: true, installable: false }];
  // One Runtime assembly, and therefore one journal, shared by every module in
  // this process. Separate stores over the same file each keep their own
  // sequence counter and their own cached view, which is how duplicate
  // sequences and stale reads appear.
  // 本进程内所有模块共用一个 Runtime 组装，因而共用一本 Journal。针对同一文件建多个
  // Store，每个都持有自己的 sequence 计数器和缓存视图——重复 sequence 与陈旧读数正是这么来的。
  const ownerDecisionNotifier = createOwnerDecisionNotifier();
  // Questions the Main Agent is blocked on. The broker is process-wide because
  // the HTTP answer route and the waiting tool call must meet in one place.
  // Main Agent 正被阻塞的问题。经纪人属于整个进程，因为 HTTP 回答路由与等待中的工具调用
  // 必须在同一处会合。
  const ownerQuestions = new OwnerQuestionBroker();
  const assembly = await createRuntimeAssembly({ dataDirectory, workspacePath, ownerDecisionNotifier });
  const journal = assembly.journal;
  // One incrementally refreshed view shared by every HTTP reader. Polling used
  // to open a store and replay the whole journal per request, which grew the
  // process heap into the hundreds of megabytes as the journal accumulated.
  // 所有 HTTP 读取共享一份增量刷新的视图。轮询过去每个请求都新开 Store 并重放整本
  // journal，随着 journal 增长把进程堆推到数百 MB。
  const runtimeView = new RuntimeViewCache(journal);
  /**
   * Close aborts background waits that have no acquisition deadline: the
   * maintenance pass's extraction lock, the governance lock its sweeps take,
   * and the post-run extraction a scheduled run queues. The controller never
   * cancels work that already holds a lock or a run that is executing; it ends
   * only the waits, so shutdown cannot be held until the shell SIGKILLs the
   * process.
   * 关停会中止没有获取截止时间的后台等待：维护轮的提炼锁、其扫描所取的治理锁，以及定时任务
   * 运行后排队的提炼。该控制器绝不取消已经持有锁的工作或正在执行的 Run；它只结束等待，使关停
   * 不会被拖到外壳 SIGKILL 进程。
   */
  const shutdown = new AbortController();
  const memoryGovernance = new MemoryGovernance({
    journal,
    store: new MdMemoryStore({ dataDirectory }),
    signal: shutdown.signal,
  });
  const improvement = new ImprovementService({ journal, governance: memoryGovernance, pipeline: assembly.memory });
  const config = new CloneConfigStore(paths);
  const whatsappSetup = new WhatsAppSetupService(dataDirectory, options.publicBaseUrl);
  const proxySecret = options.proxySecret?.trim();
  if (serverMode && (proxySecret === undefined || proxySecret.length < 32)) {
    throw new Error("Server deployment requires a proxy secret with at least 32 characters.");
  }
  const scheduler = new LocalScheduler({
    store: schedules,
    run: async (schedule, occurrence) => {
      return await runQuery(dataDirectory, schedule.query, {
        kind: "schedule",
        payload: {
          scheduleId: schedule.id,
          occurrenceId: occurrence.id,
          occurrenceKey: occurrence.runKey,
          scheduleKind: schedule.kind,
          scheduleDescription: describeSchedule(schedule),
        },
      }, await agentSettings.get(), { workspacePath, memorySignal: shutdown.signal, ownerDecisionNotifier });
    },
  });
  // The opportunity plane and the daily bad-case report share the same
  // journal. The report is opt-in: without reporting.json there is no email.
  // 机会平面与每日坏案例报告共享同一本 Journal。报告是显式开启的：没有 reporting.json
  // 就不会发邮件。
  // Accepted plans must actually run. Without this consumer a Run reaching
  // "queued" would sit there while the GUI claims progress.
  // 已接受的计划必须真的跑起来。没有这个消费者，到达 "queued" 的 Run 会一直停在那里，
  // 而 GUI 却宣称正在推进。
  const { runtime: queueRuntime } = assembly;
  const runQueue = new RunQueueConsumer({
    runtime: queueRuntime,
    journal,
    registry: async () => createConfiguredAgentRegistry((await agentSettings.get()).agents, { dataDirectory, workspacePath }),
    onError: (runId, error) => {
      logJson("error", "Run failed", {
        runId,
        error: error instanceof Error ? error.message : String(error),
      });
    },
    // The guardian: when a background run settles, say what happened in the
    // conversation, so the next turn — human or Main Agent — starts from the
    // result instead of a status colour.
    // 守护线程：后台 Run 落定时，在对话里说明发生了什么，使下一轮——不论是人还是 Main
    // Agent——从结果开始，而不是从一个状态颜色开始。
    onSettled: (runId) => recordWorkUpdate(dataDirectory, journal, queueRuntime, runId),
  });
  runQueue.start();
  const opportunityService = new OpportunityService(journal);
  const badCaseLog = new BadCaseLog({ dataDirectory });
  await badCaseLog.appendNew(await journal.list()).catch(() => undefined);
  const reporting = await readJsonFile<DailyReportSettings>(join(dataDirectory, "reporting.json"));
  const reportRunner = reporting === undefined
    ? undefined
    : new DailyReportRunner({
        journal,
        dataDirectory,
        settings: reporting,
        opportunities: () => opportunityService.list(),
      });
  let reportInFlight: Promise<void> | undefined;
  let reportTimer: NodeJS.Timeout | undefined;
  if (reportRunner !== undefined && reporting?.enabled === true) {
    reportTimer = setInterval(() => {
      if (reportInFlight !== undefined) return;
      reportInFlight = reportRunner.maybeSend().then((result) => {
        if (result === "unknown") logJson("error", "A daily report has an unknown delivery outcome; review it before retrying");
      }).catch((error: unknown) => {
        logJson("error", "Daily report delivery failed; review its outcome before retrying", {
          error: error instanceof Error ? error.message : String(error),
        });
      }).finally(() => { reportInFlight = undefined; });
    }, 3_600_000);
    reportTimer.unref();
  }

  // Derived storage (checkpoints, snapshots, failed traces, the companion log)
  // is swept by the daemon that writes it. The first pass runs shortly after
  // start so an old clone home shrinks without waiting for a full interval;
  // neither timer keeps a short-lived process alive.
  // 派生存储（检查点、快照、失败轨迹、companion 日志）由写入它的守护进程清扫。首轮在启动后
  // 不久运行，使陈旧的 clone home 无需等待整个间隔就能缩小；两个定时器都不会阻止短命进程退出。
  const storageSweepInterval = resolveStorageSweepInterval();
  let storageSweepInFlight: Promise<void> | undefined;
  const runStorageSweep = (): void => {
    if (storageSweepInFlight !== undefined) return;
    storageSweepInFlight = governStorage(dataDirectory, { pruneWorkspaceHistory: true }).then((result) => {
      if (result.reclaimedBytes > 0) {
        logJson("info", "Storage sweep reclaimed disk space", {
          reclaimedBytes: result.reclaimedBytes,
          removed: result.removed.length,
        });
      }
    }).catch((error: unknown) => {
      logJson("error", "Storage sweep failed", { error: error instanceof Error ? error.message : String(error) });
    }).finally(() => { storageSweepInFlight = undefined; });
  };
  const storageSweepTimer = setInterval(runStorageSweep, storageSweepInterval);
  storageSweepTimer.unref();
  const storageSweepBootstrap = setTimeout(runStorageSweep, 30_000);
  storageSweepBootstrap.unref();

  /**
   * The background loop that keeps the twin's own state moving.
   *
   * Two things previously only happened at startup or not at all: scanning for
   * opportunities, and turning a completed run's `memory.candidate.requested`
   * into a reviewable candidate when a miner is configured (otherwise the job
   * is recorded as a zero-candidate extraction). Both are what makes the twin
   * appear to notice things and learn, so both belong on a timer rather than on
   * a user action.
   *
   * 让分身自身状态持续推进的后台循环。
   *
   * 之前有两件事只在启动时发生、或根本不发生：扫描机会，以及在配置了提炼器时把已完成 Run 的
   * `memory.candidate.requested` 转成可审核的候选（未配置时则记录为零候选提炼）。这两件事
   * 正是“分身会注意到事情、会学习”的来源，因此它们属于定时器，而不是属于某个用户动作。
   */
  /**
   * The workspace ledger's capture cadence. The attempt is checked on every
   * maintenance tick, and the library itself skips a folder captured within
   * the last 30 minutes, so a slow or sleeping daemon cannot turn this into a
   * per-tick scan. The first attempt is deliberately one tick after start, not
   * at start: a daemon that is still being connected to (or a test that opens
   * and closes a home within a second) must not have a background writer
   * racing its cleanup, and a daily ledger loses nothing by waiting five
   * minutes. Capture is after the first-paint work: the owner's opportunity
   * cards must not wait for a 130 GB folder's baseline.
   * 工作区台账的采集节奏。每次维护 tick 都检查尝试，库本身又会跳过 30 分钟内已采集的
   * 文件夹，因此守护进程卡顿或休眠都不会把它变成每 tick 一次扫描。首次尝试刻意安排在启动
   * 后的下一个 tick，而不是启动时：仍在建立连接的守护进程（或在 1 秒内打开又关闭 home 的
   * 测试）不能有后台写入者与清理竞争；每日台账晚五分钟也不会丢失任何东西。采集排在首屏
   * 工作之后：所有者的机会卡不能等一个 130 GB 文件夹的基线。
   */
  let lastLedgerCaptureAttemptAt = Date.now();
  let ledgerCaptureInFlight: Promise<void> | undefined;
  const LEDGER_CAPTURE_ATTEMPT_INTERVAL_MS = 5 * 60_000;
  // The daemon is already the resident launchd agent, so this watcher runs
  // whether or not the window is open. It records operations only; content
  // stays on the capture cadence. 守护进程本身就是常驻 launchd 代理，因此无论窗口是否
  // 打开，这个监听器都在运行。它只记录操作；内容仍按采集节奏走。
  const workspaceWatcher = new WorkspaceWatcher({
    dataDirectory,
    onError: (message, error) => logJson("error", message, {
      error: error instanceof Error ? error.message : String(error),
    }),
  });
  const runMaintenance = async (): Promise<void> => {
    if (shutdown.signal.aborted) return;
    // The reconcile pass runs before the scan and settles what landed since
    // the last tick — commitments served by verified runs, occurrences that
    // passed unsatisfied. The scan then reads the advanced due dates, so a
    // settled Friday proposes next Friday's card instead of re-proposing a
    // past one. Order is the loop: observe, settle, then look for new diffs.
    // 收敛扫描先于机会扫描运行，结算自上次 tick 以来落地的东西——被已验证 Run 服务过的
    // 承诺、未被满足而错过的周期。机会扫描随后读到推进后的到期时间，因此被结算的周五
    // 提出的是下一个周五的卡片，而不是重复提出已过去的那个。顺序即环路：观察、结算、
    // 再找新的差异。
    await reconcileCommitments(journal).catch(() => undefined);
    // The scan comes before every lock-taking step. It is the one piece of
    // maintenance the owner sees on first paint (the opportunity and attention
    // strips), and both the extraction lock and the governance lock have no
    // acquisition deadline: putting it after either would let another process
    // keep the cards empty for as long as it holds the lock.
    // 机会扫描放在每一个会取锁的步骤之前。它是所有者首屏就能看到的维护产出（机会条与注意力
    // 条），而提炼锁与治理锁都没有获取截止时间：把它放在任一锁之后，都会让别的进程持锁期间
    // 卡片一直为空。
    await opportunityService.scanAndRecord().catch(() => undefined);
    // One-time: candidates the retired deterministic miner wrote are copies of
    // their task objectives, not memories. Rejecting them once, with a reason,
    // stops the review list from asking about work orders forever. A failure is
    // retried on the next tick rather than dropping the cleanup.
    // 一次性：已退役的确定性提炼器写下的候选是任务目标的复制，不是记忆。带理由拒绝一次，
    // 使审核列表不再永远询问工作单。失败会在下一次 tick 重试，而不是放弃清理。
    if (!restatedCandidatesRetired) {
      try {
        await memoryGovernance.rejectRestatedCandidates();
        restatedCandidatesRetired = true;
      } catch (error: unknown) {
        if (shutdown.signal.aborted) return;
        logJson("error", "Legacy memory-candidate cleanup failed; it will retry", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    // Expired memories are already hidden from recall; archiving them makes the
    // state honest and journals the reason. 过期记忆召回时已被隐藏；归档让状态与事实一致并记录原因。
    // The improvement sweep runs before the idle sweep so a memory the loop is
    // about to judge is not archived for idleness first.
    // 改进扫描先于闲置扫描，使环路即将评判的记忆不会先因闲置被归档。
    if (ImprovementService.enabled()) {
      await improvement.sweep().catch((error: unknown) => {
        if (shutdown.signal.aborted) return;
        logJson("error", "Improvement sweep failed", { error: error instanceof Error ? error.message : String(error) });
      });
    }
    await memoryGovernance.archiveIdle().catch((error: unknown) => {
      if (shutdown.signal.aborted) return;
      logJson("error", "Memory idle sweep failed", { error: error instanceof Error ? error.message : String(error) });
    });
    await memoryGovernance.expireDue().catch((error: unknown) => {
      if (shutdown.signal.aborted) return;
      logJson("error", "Memory expiry sweep failed", { error: error instanceof Error ? error.message : String(error) });
    });
    await badCaseLog.appendNew(await journal.list()).catch(() => undefined);
    // The daily ledger is recording, not work: a failure is logged and retried
    // on the next tick, and it must never be the reason a turn or a run waits.
    // 每日台账是"记录"，不是"工作"：失败只记日志并在下一次 tick 重试，绝不能让某个回合
    // 或 Run 因为它而等待。
    if (!shutdown.signal.aborted && ledgerCaptureInFlight === undefined && Date.now() - lastLedgerCaptureAttemptAt >= LEDGER_CAPTURE_ATTEMPT_INTERVAL_MS) {
      lastLedgerCaptureAttemptAt = Date.now();
      // Detached from the pass: a 130 GB folder's first baseline must not keep
      // the owner's opportunity cards and memory drain waiting. The per-folder
      // lock and the 30-minute interval keep overlapping attempts benign.
      // 与维护轮解耦：130 GB 文件夹的首次基线不能拖住所有者的机会卡与记忆排空。每文件夹
      // 锁与 30 分钟间隔使重叠尝试保持无害。
      ledgerCaptureInFlight = (async () => {
        const folders = await knownOwnerFolders(dataDirectory, { limit: 5 }).catch(() => []);
        await captureWorkspaceLedger({
          dataDirectory,
          folders: folders.map((folder) => folder.path),
          now: new Date(),
          signal: shutdown.signal,
        });
      })().catch((error: unknown) => {
        logJson("error", "Workspace ledger capture failed; it will retry", {
          error: error instanceof Error ? error.message : String(error),
        });
      }).finally(() => { ledgerCaptureInFlight = undefined; });
    }
    if (shutdown.signal.aborted) return;
    // Drain every pending job: a completed run must not wait for the next tick
    // to become something the owner can review, and a job with no miner must
    // record its zero-candidate extraction so the loop does not retry it
    // forever. This is the only step whose wait can be unbounded, so it runs
    // last; the signal ends the wait on shutdown and the job stays pending.
    // 排空所有待处理任务：已完成的 Run 不应等到下一次 tick 才变成所有者可审核的东西；
    // 没有提炼器的任务必须记录零候选提炼，使循环不会永远重试它。这是唯一可能无限等待的
    // 步骤，因此放在最后；关停信号结束等待，任务保持待处理。
    try {
      await assembly.memory.rebuild();
      for (let drained = 0; drained < 50 && assembly.memory.hasPending(); drained += 1) {
        if (shutdown.signal.aborted) return;
        await assembly.memory.processNext(undefined, { signal: shutdown.signal });
      }
    } catch (error: unknown) {
      if (shutdown.signal.aborted) return;
      logJson("error", "Memory extraction failed; the job remains pending", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (assembly.conversationMemory !== undefined) {
      await assembly.conversationMemory.processDue({ signal: shutdown.signal }).catch((error: unknown) => {
        if (shutdown.signal.aborted) return;
        logJson("error", "Conversation memory extraction failed; the batch remains pending", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }
    if (!shutdown.signal.aborted) {
      await memoryGovernance.autoPromoteUsefulCandidates().catch((error: unknown) => {
        if (shutdown.signal.aborted) return;
        logJson("error", "Memory auto-promotion failed; useful candidates remain pending", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }
  };
  let maintenanceInFlight: Promise<void> | undefined;
  let restatedCandidatesRetired = false;
  const startMaintenance = (): Promise<void> => {
    if (maintenanceInFlight !== undefined) return maintenanceInFlight;
    maintenanceInFlight = runMaintenance().finally(() => { maintenanceInFlight = undefined; });
    return maintenanceInFlight;
  };
  const noteMaintenanceFailure = (error: unknown): void => logJson("error", "Maintenance failed", {
    error: error instanceof Error ? error.message : String(error),
  });
  // The first pass runs after the endpoint is published, not before the server
  // listens: it takes the cross-process memory-extraction lock, whose
  // acquisition has no deadline. Waiting for it here made one held lock — a
  // second sidecar mid-extraction, or a miner waiting on a model — look like an
  // app that never finishes starting: the daemon was alive but never listened,
  // and the window stayed on 正在连接.
  // 首轮维护在端点发布之后运行，而不是在服务器监听之前：它会获取跨进程的记忆提炼锁，而该锁
  // 没有获取截止时间。在这里等待它，使一次持锁——另一个 sidecar 正在提炼，或提炼器正等模型——
  // 表现得像永远启动不完：Daemon 活着但从不监听，窗口停在"正在连接"。
  const maintenance = setInterval(() => {
    void startMaintenance().catch(noteMaintenanceFailure);
  }, 5 * 60_000);
  maintenance.unref();

  const streamKeepaliveMs = options.streamKeepaliveMs ?? DEFAULT_STREAM_KEEPALIVE_MS;
  const idleSleepGuard = options.idleSleepGuard ?? createIdleSleepGuard();
  const bound = { port };
  const server = createServer(async (request, response) => {
    try {
      // In development each request re-reads the asset it serves, so an edit
      // under a running daemon cannot leave the window on a stale script that
      // calls functions the served copy no longer defines.
      // 开发模式下每个请求重读它要提供的资源，因此在守护运行期间的编辑不会让窗口停留在
      // 调用了旧函数定义的陈旧脚本上。
      const fresh = reloadClientAssets && request.url !== undefined
        ? {
            ...(request.url === "/app.js" ? { clientJs: await serveAsset("clientJs") } : {}),
            ...(request.url === "/components.js" ? { componentJs: await serveAsset("componentJs") } : {}),
            ...(request.url === "/audit.js" ? { auditJs: await serveAsset("auditJs") } : {}),
            ...(request.url === "/memory.js" ? { memoryJs: await serveAsset("memoryJs") } : {}),
            ...(request.url === "/tool-format.js" ? { toolFormatJs: await serveAsset("toolFormatJs") } : {}),
            ...(request.url === "/" ? { client: injectCompanionToken(await serveAsset("client"), token) } : {}),
            ...(request.url === "/style.css" ? { clientCss: await serveAsset("clientCss") } : {}),
            ...(request.url === "/components.css" ? { componentCss: await serveAsset("componentCss") } : {}),
            ...(request.url === "/audit.css" ? { auditCss: await serveAsset("auditCss") } : {}),
            ...(request.url === "/memory.css" ? { memoryCss: await serveAsset("memoryCss") } : {}),
            ...(request.url === "/tokens.css" ? { tokensCss: await serveAsset("tokensCss") } : {}),
            ...(request.url === "/dark-theme.css" ? { darkThemeCss: await serveAsset("darkThemeCss") } : {}),
            ...(request.url === "/command-palette.css" ? { commandPaletteCss: await serveAsset("commandPaletteCss") } : {}),
            ...(request.url === "/slash-menu.css" ? { slashMenuCss: await serveAsset("slashMenuCss") } : {}),
            ...(request.url === "/workbench.css" ? { workbenchCss: await serveAsset("workbenchCss") } : {}),
            ...(request.url === "/redesign.css" ? { redesignCss: await serveAsset("redesignCss") } : {}),
            ...(request.url === "/markdown.css" ? { markdownCss: await serveAsset("markdownCss") } : {}),
          }
        : {};
      await handleRequest(request, response, {
        host,
        listenPort: bound.port,
        allowRemoteHost: serverMode,
        proxySecret,
        token,
        startedAt,
        dataDirectory,
        workspacePath,
        homeDirectory,
        paths,
        config,
        client: clientHtml,
        clientCss,
        componentCss,
        clientJs,
        componentJs,
        auditCss,
        auditJs,
        memoryCss,
        memoryJs,
        toolFormatJs,
        tokensCss,
        darkThemeCss,
        commandPaletteCss,
        slashMenuCss,
        workbenchCss,
        redesignCss,
        markdownCss,
        ...fresh,
        schedules,
        sessions,
        agentSettings,
        agents: [
          { id: "native", title: "Native worker", command: "in-process", installed: true, installable: false },
        ],
        activeProviders: providers.ids(),
        memoryGovernance,
        improvement,
        reportRunner,
        opportunityService,
        whatsappSetup,
        badCaseLog,
        journal,
        runtimeView,
        runtime: queueRuntime,
        runQueue,
        capacityGate: assembly.capacityGate,
        authority: assembly.authority,
        ownerDecisionNotifier,
        ownerQuestions,
        refreshCapacityPin: assembly.refreshCapacityPin,
        streamKeepaliveMs,
        idleSleepGuard,
      });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : "The local runtime encountered an unexpected error.";
      sendJson(response, error instanceof RequestBodyTooLargeError ? 413 : 500, { error: message });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("The local companion did not expose a TCP address.");
  }
  const localHost = host === "0.0.0.0" ? "127.0.0.1" : host === "::" ? "::1" : host;
  const url = `http://${localHost === "::1" ? "[::1]" : localHost}:${address.port}`;
  const endpointStartedAt = new Date().toISOString();
  await persistCompanionEndpoint(dataDirectory, url, endpointStartedAt);
  // The window can connect now. Periodic work settles the twin's state and may
  // take a while — or wait on a lock — so it runs behind the published endpoint
  // instead of in front of it.
  // 窗口现在可以连接了。周期性工作会收敛分身状态，可能耗时、也可能等锁；因此它在已发布的
  // 端点之后运行，而不是挡在它前面。
  void startMaintenance().catch(noteMaintenanceFailure);
  void workspaceWatcher.start().catch((error: unknown) => {
    logJson("error", "Workspace watcher failed to start", {
      error: error instanceof Error ? error.message : String(error),
    });
  });
  void whatsappSetup.initialize().catch((error: unknown) => {
    logJson("error", "WhatsApp bridge initialization failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  });
  bound.port = address.port;
  scheduler.start();
  return {
    url,
    token,
    // Shutdown waits for the queue: a consumer still writing into the data
    // directory after close() resolves is a corrupted journal.
    // 关闭要等待队列：close() 返回后仍在往数据目录写入的消费者，意味着损坏的 Journal。
    close: async () => {
      try {
      clearInterval(maintenance);
      if (reportTimer !== undefined) clearInterval(reportTimer);
      clearInterval(storageSweepTimer);
      clearTimeout(storageSweepBootstrap);
      // A pass waiting for the extraction lock must not hold shutdown: abort
      // the wait first, then let the pass unwind before the stores close.
      // 等待提炼锁的维护轮不得拖住关停：先中止等待，让维护轮在存储关闭前解除。
      shutdown.abort();
      // A turn blocked on an owner question must not outlive the server.
      // 阻塞在所有者问题上的回合不能比服务器活得更久。
      ownerQuestions.closeAll();
      const serverClosed = new Promise<void>((resolve, reject) => {
        server.close((error) => (error === undefined ? resolve() : reject(error)));
      });
      // An open SSE stream keeps `server.close` pending until the client goes
      // away, so a desktop window left open would block shutdown forever.
      // Destroy idle and active sockets once the queue has stopped.
      // 打开的 SSE 流会让 `server.close` 一直挂起，直到客户端断开，因此一个开着的桌面窗口会
      // 永远阻塞关停。队列停止后销毁空闲与活动连接。
      await scheduler.stop();
      await runQueue.stop();
      await Promise.allSettled([maintenanceInFlight, reportInFlight, storageSweepInFlight, ledgerCaptureInFlight, workspaceWatcher.close()]);
      server.closeAllConnections?.();
      await serverClosed;
      await clearCompanionEndpointIfOwned(dataDirectory, endpointStartedAt);
      await memoryGovernance.close();
      // Release the journal last: the queue and governance above may still be
      // finishing writes, and closing the database under them would lose those
      // records or fail the shutdown.
      // 最后释放 Journal：上面的队列与记忆治理可能仍在收尾写入，在它们下面关掉数据库
      // 会丢记录或让关停失败。
      assembly.close();
      } finally {
        idleSleepGuard.dispose();
        // Release the home last, after the endpoint and the journal. A successor
        // that starts after this point must see a fully closed runtime.
        // 最后释放 home，在端点与 Journal 之后。此后启动的继任者必须看到一个完全关闭的运行时。
        await instanceLock.release();
      }
    },
  };
  } catch (error: unknown) {
    await instanceLock.release();
    throw error;
  }
}

/**
 * The config as the settings API may show it: the endpoint and the model are
 * public, the credential is not. Every response that carries a config goes
 * through here, so no route can leak the key by forgetting.
 * 设置接口可展示的配置：端点与模型是公开的，凭据不是。每个携带配置的响应都经过这里，
 * 因此没有哪条路由会因为忘记而泄漏密钥。
 */
function publicConfig(config: Awaited<ReturnType<CloneConfigStore["get"]>>): Record<string, unknown> {
  const { mainAgentApiKey, modelProfiles, ...rest } = config;
  return {
    ...rest,
    ...(mainAgentApiKey === undefined ? {} : { hasMainAgentApiKey: true }),
    ...(modelProfiles === undefined ? {} : {
      modelProfiles: modelProfiles.map(({ apiKey, ...profile }) => ({
        ...profile,
        ...(apiKey === undefined ? {} : { hasApiKey: true }),
      })),
    }),
  };
}

/** One profile as the settings API may show it: never the credential. 设置接口可展示的单个资料：绝不包含凭据。 */
function publicProfile(profile: ModelProfile): Record<string, unknown> {
  const { apiKey, ...rest } = profile;
  return {
    ...rest,
    ...(apiKey === undefined ? {} : { hasApiKey: true }),
  };
}

function profileLabelFor(profile: ModelProfile): string {
  return profile.label?.trim() || profile.id;
}

function profileLegacyFields(profile: ModelProfile): {
  mainAgentModel: string;
  mainAgentBaseUrl: string;
  mainAgentApiKey: string;
} {
  return {
    mainAgentModel: profile.model,
    mainAgentBaseUrl: profile.baseUrl,
    mainAgentApiKey: profile.apiKey ?? "",
  };
}

/** Enabled main-capable profiles' models as composite composer references. 把已启用主模型资料的模型生成为组合选择引用。 */
function profileModelOptions(profiles: readonly ModelProfile[]): Array<{
  id: string;
  provider: string;
  reference: string;
  label: string;
  contextWindow?: number;
}> {
  const seen = new Set<string>();
  const options: Array<{
    id: string;
    provider: string;
    reference: string;
    label: string;
    contextWindow?: number;
  }> = [];
  for (const profile of profiles) {
    if (!profileSupportsUse(profile, "main")) continue;
    const modelIds = profile.models !== undefined && profile.models.length > 0 ? profile.models : [profile.model];
    for (const modelId of modelIds) {
      const reference = profileModelReference(profile.id, modelId);
      if (seen.has(reference)) continue;
      seen.add(reference);
      options.push({
        id: modelId,
        provider: profileLabelFor(profile),
        reference,
        label: modelId,
        ...(profile.contextWindow === undefined ? {} : { contextWindow: profile.contextWindow }),
      });
    }
  }
  return options;
}

interface WorkbenchPayload {
  generatedAt: string;
  deliverables: Awaited<ReturnType<typeof buildDeliverablePage>>;
  starters: StarterScenario[];
  health: {
    view: HealthView;
  };
}

/**
 * The health payload is shared by `/api/health` and the workbench so the two
 * surfaces cannot disagree about what was measured.
 *
 * 健康载荷由 `/api/health` 与工作台共用，使两个界面不会对“测到了什么”产生分歧。
 */
async function buildHealthPayload(context: {
  journal: JournalStore;
  runtime: CloneRuntime;
  runtimeView?: { get(): Promise<unknown> };
  runQueue: RunQueueConsumer;
  capacityGate: CapacityGate;
  startedAt: number;
}): Promise<HealthPayload> {
  let journal: "ok" | "error" = "ok";
  try {
    if (context.runtimeView !== undefined) {
      await context.runtimeView.get();
    } else {
      await context.journal.list();
    }
  } catch {
    // The shared view can fail on an event that does not replay; health
    // reports the journal as unhealthy only when a fresh read also fails.
    // 共享视图可能因无法重放的事件失败；只有全新读取也失败时，健康检查才把 journal 报为异常。
    try {
      await context.journal.list();
    } catch {
      journal = "error";
    }
  }
  let runs = emptyRunMetrics();
  let usage = summarizeUsage([]);
  let recovery = summarizeRecovery([]);
  try {
    await context.runtime.refresh();
    runs = summarizeRuns(context.runtime.listRuns());
    const events = await context.journal.list();
    usage = summarizeUsage(events);
    recovery = summarizeRecovery(events);
  } catch {
    // Health still answers; missing run counts are better than a 500.
    // Health 仍然应答；缺 Run 计数好过 500。
  }
  return {
    ok: journal === "ok",
    pid: process.pid,
    uptimeMs: Date.now() - context.startedAt,
    journal,
    queue: {
      inFlight: context.runQueue.inFlight().length,
      waiting: context.capacityGate.waiting,
      limit: context.capacityGate.snapshot().limit,
    },
    runs,
    usage,
    recovery,
  };
}

/**
 * One product read: deliverables, starter scenarios and measured health.
 * Deliverables are derived from the Journal; starters only prefill the
 * composer; health is the same payload `/api/health` reports.
 *
 * 一次产品读取：成果、任务起点与实测健康。成果从 Journal 派生；起点只填充输入框；健康
 * 与 `/api/health` 报告的是同一份载荷。
 */
async function buildWorkbenchPayload(
  context: {
    dataDirectory: string;
    workspacePath: string;
    journal: JournalStore;
    runtime: CloneRuntime;
    runQueue: RunQueueConsumer;
    capacityGate: CapacityGate;
    startedAt: number;
    config: CloneConfigStore;
    whatsappSetup: WhatsAppSetupService;
  },
  query: { query?: string; kind?: DeliverableKind | "all"; limit?: number; offset?: number } = {},
): Promise<WorkbenchPayload> {
  const events = await context.journal.list();
  const state = replay(events);
  const runTitles = new Map(Object.values(state.runs).map((run) => [run.id, state.tasks[run.taskId]?.title ?? run.id]));
  const conversationByRun = mainAgentRunConversations(events);
  const deliverables = await buildDeliverablePage(events, {
    workspaceRoot: context.workspacePath,
    runTitles,
    conversationByRun,
    ...(query.query === undefined ? {} : { query: query.query }),
    ...(query.kind === undefined ? {} : { kind: query.kind }),
    ...(query.limit === undefined ? {} : { limit: query.limit }),
    ...(query.offset === undefined ? {} : { offset: query.offset }),
  });
  const config = await context.config.get();
  const modelAvailable = Boolean(
    config.mainAgentModel
    || process.env.CLONE_AI_NATIVE_MODEL
    || process.env.CLONE_AI_MAIN_MODEL,
  );
  const catalog = await readToolCatalog(context.dataDirectory, context.workspacePath).catch(() => undefined);
  const networkAvailable = catalog?.servers.some((server) => server.enabled && server.tools.some((tool) => tool.risk === "network")) ?? false;
  const whatsapp = await context.whatsappSetup.status().catch(() => undefined);
  const starters = listStarterScenarios(config.locale, {
    model: modelAvailable,
    network: networkAvailable,
    schedule: true,
    mobile: whatsapp?.configured === true && whatsapp.bindingEnabled !== false,
  });
  const raw = await buildHealthPayload(context);
  const readiness = await readLatestProductReadiness(context.dataDirectory);
  return {
    generatedAt: new Date().toISOString(),
    deliverables,
    starters,
    health: {
      view: buildHealthView(raw, { locale: config.locale, ...(readiness === undefined ? {} : { readiness }) }),
    },
  };
}

/**
 * Read the newest `npm run product:check` record, if one exists. A malformed
 * record is ignored rather than crashing the workbench.
 *
 * 读取最新的 `npm run product:check` 记录；损坏的记录会被忽略，而不是让工作台崩溃。
 */
async function readLatestProductReadiness(dataDirectory: string): Promise<ProductReadiness | undefined> {
  // `product:check` writes under the checkout's `.clone-ai/product`; a daemon
  // launched elsewhere may keep its data under `dataDirectory`. Read both so
  // the health view does not report "Not run" for a record that exists.
  // `product:check` 写在检出目录的 `.clone-ai/product`；从别处启动的守护进程可能把数据放在
  // `dataDirectory`。两处都读，避免健康视图对已存在的记录报告"未运行"。
  const directories = [join(dataDirectory, "product"), join(process.cwd(), ".clone-ai", "product")];
  const files: string[] = [];
  for (const directory of directories) {
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    files.push(...entries
      .filter((entry) => entry.isFile() && /^readiness-.*\.json$/.test(entry.name))
      .map((entry) => join(directory, entry.name)));
  }
  const latest = files.sort().at(-1);
  if (latest === undefined) return undefined;
  try {
    const parsed = JSON.parse(await readFile(latest, "utf8")) as Partial<ProductReadiness>;
    if (typeof parsed.ready !== "boolean" || typeof parsed.checkedAt !== "string" || !Array.isArray(parsed.blockers) || !Array.isArray(parsed.checks)) {
      return undefined;
    }
    return parsed as ProductReadiness;
  } catch {
    return undefined;
  }
}

function parseDeliverableKind(value: string | null): DeliverableKind | "all" {
  const allowed = new Set<DeliverableKind | "all">(["all", "document", "image", "video", "code", "data", "archive", "other"]);
  return value !== null && allowed.has(value as DeliverableKind | "all") ? value as DeliverableKind | "all" : "all";
}

function parsePositiveInteger(value: string | null): number | undefined {
  if (value === null || value.trim().length === 0) return undefined;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function parseNonNegativeInteger(value: string | null): number | undefined {
  if (value === null || value.trim().length === 0) return undefined;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

async function handleRequest(
  request: IncomingMessage,
  response: ServerResponse,
  context: {
    host: string;
    listenPort: number;
    allowRemoteHost: boolean;
    proxySecret?: string;
    token: string;
    startedAt: number;
    dataDirectory: string;
    workspacePath: string;
    homeDirectory: string;
    paths: ClonePaths;
    config: CloneConfigStore;
    client: string;
    clientCss: string;
    componentCss: string;
    clientJs: string;
    componentJs: string;
    auditCss: string;
    auditJs: string;
    memoryCss: string;
    memoryJs: string;
    toolFormatJs: string;
    tokensCss: string;
    darkThemeCss: string;
    commandPaletteCss: string;
    slashMenuCss: string;
    workbenchCss: string;
    redesignCss: string;
    markdownCss: string;
    schedules: ScheduleStore;
    sessions: SessionStore;
    agentSettings: WorkerSettingsStore;
    agents: Array<{ id: string; title: string; command: string; installed: boolean; installable: boolean }>;
    activeProviders: string[];
    memoryGovernance: MemoryGovernance;
    improvement: ImprovementService;
    reportRunner?: DailyReportRunner;
    opportunityService: OpportunityService;
    whatsappSetup: WhatsAppSetupService;
    badCaseLog: BadCaseLog;
    journal: JournalStore;
    runtimeView: RuntimeViewCache;
    runtime: CloneRuntime;
    runQueue: RunQueueConsumer;
    capacityGate: CapacityGate;
    authority: StandingPolicyStore;
    /** Owner notification for approvals/reviews; macOS-only and optional. 审批/复核的所有者通知；仅 macOS，可选。 */
    ownerDecisionNotifier?: OwnerDecisionNotifier;
    /** Questions the Main Agent is blocked on. Main Agent 正在阻塞等待的问题。 */
    ownerQuestions: OwnerQuestionBroker;
    /** Re-reads the owner's pinned worker concurrency after a settings change. 设置变更后重新读取所有者固定的 Worker 并发上限。 */
    refreshCapacityPin: () => Promise<void>;
    /** SSE keepalive interval for an in-flight streaming turn. 在途流式回合的 SSE 保活间隔。 */
    streamKeepaliveMs: number;
    /** Holds a macOS idle-sleep assertion while a turn is in flight. 回合在途期间持有 macOS 空闲休眠断言。 */
    idleSleepGuard: IdleSleepGuard;
  },
): Promise<void> {
  const url = new URL(request.url ?? "/", `http://${context.host === "::1" ? "[::1]" : context.host}`);
  const method = request.method ?? "GET";
  if (context.proxySecret !== undefined
    && headerValue(request.headers["x-clone-proxy-secret"]) !== context.proxySecret) {
    sendJson(response, 403, { error: "A trusted reverse proxy is required." });
    return;
  }
  const authorized = authorizeCompanionRequest({
    method,
    pathname: url.pathname,
    hostHeader: headerValue(request.headers.host),
    originHeader: headerValue(request.headers.origin),
    authorization: headerValue(request.headers["x-clone-ai-token"]) !== undefined
      ? `Bearer ${headerValue(request.headers["x-clone-ai-token"])}`
      : headerValue(request.headers.authorization),
    token: context.token,
    listenPort: context.listenPort,
    allowRemoteHost: context.allowRemoteHost,
  });
  if (!authorized.ok) {
    sendJson(response, authorized.status, { error: authorized.error });
    return;
  }

  if (method === "GET" && url.pathname === "/api/health") {
    const health = await buildHealthPayload({ ...context, runtimeView: context.runtimeView });
    sendJson(response, health.ok ? 200 : 503, health);
    return;
  }

  if (method === "GET" && url.pathname === "/api/context/ledger") {
    // Owner-facing context ledger: the latest turn's ledger (or the latest turn
    // of one conversation), its compactions and the route attempts behind it.
    // 面向所有者的上下文账本：最近一回合的账本（或某对话最近一回合）、压缩记录及背后的路由尝试。
    const requestedConversation = url.searchParams.get("conversationId")?.trim();
    const turns = projectTurnAudits(await context.journal.list())
      .filter((turn) => requestedConversation === undefined || requestedConversation.length === 0 || turn.conversationId === requestedConversation)
      .filter((turn) => turn.context !== undefined || turn.compactions.length > 0)
      .sort((left, right) => (Date.parse(right.startedAt) || 0) - (Date.parse(left.startedAt) || 0));
    const latest = turns[0];
    if (latest === undefined) {
      sendJson(response, 404, { error: "No context accounting has been recorded yet." });
      return;
    }
    const checkpoint = latest.conversationId === undefined
      ? undefined
      : await readManualCompaction(context.dataDirectory, latest.conversationId);
    sendJson(response, 200, {
      turnId: latest.turnId,
      conversationId: latest.conversationId,
      startedAt: latest.startedAt,
      modelId: latest.usage?.modelId ?? latest.modelId ?? null,
      modelProfileId: latest.usage?.modelProfileId ?? null,
      context: latest.context ?? null,
      compactions: latest.compactions,
      routeAttempts: latest.usage?.routeAttempts ?? [],
      ...(checkpoint === undefined ? {} : {
        manualCompaction: {
          at: checkpoint.at,
          droppedTurns: checkpoint.droppedTurns,
          keptTurns: checkpoint.keptTurns,
          throughTurnId: checkpoint.throughTurnId,
          estimatedTokensBefore: checkpoint.estimatedTokensBefore,
          estimatedTokensAfter: checkpoint.estimatedTokensAfter,
        },
      }),
    });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/context/compact") {
    // Manual compaction behind the Context popover: summarise older completed
    // turns deterministically and persist the cut so later turns rebuild a
    // smaller history. The full transcript stays in the ledger.
    // 上下文弹层里的手动压缩：对较早的已完成回合做确定性摘要并持久化切点，后续回合重建更小
    // 的历史。完整转录仍留在台账。
    const body = await readJsonBody(request);
    const parsed = parseConversationId(body.conversationId);
    if (!parsed.ok) {
      sendJson(response, 400, { error: parsed.error });
      return;
    }
    try {
      const outcome = await compactMainAgentConversation(context.dataDirectory, parsed.id);
      if (!outcome.ok) {
        sendJson(response, 400, { error: outcome.error });
        return;
      }
      const { checkpoint, droppedTurns, keptTurns, beforeTokens, afterTokens } = outcome.result;
      sendJson(response, 200, {
        ok: true,
        conversationId: parsed.id,
        droppedTurns,
        keptTurns,
        beforeTokens,
        afterTokens,
        savedTokens: Math.max(0, beforeTokens - afterTokens),
        at: checkpoint.at,
      });
    } catch (error: unknown) {
      sendJson(response, 500, { error: error instanceof Error ? error.message : "Manual compaction failed." });
    }
    return;
  }

  if (method === "GET" && url.pathname === "/api/workbench") {
    const payload = await buildWorkbenchPayload(context, {
      query: url.searchParams.get("q") ?? undefined,
      kind: parseDeliverableKind(url.searchParams.get("kind")),
      limit: parsePositiveInteger(url.searchParams.get("limit")),
      offset: parseNonNegativeInteger(url.searchParams.get("offset")),
    });
    sendJson(response, 200, payload);
    return;
  }

  const deliverablePreviewMatch = url.pathname.match(/^\/api\/workbench\/deliverables\/([^/]+)\/preview$/);
  if (method === "GET" && deliverablePreviewMatch?.[1] !== undefined) {
    let deliverableId: string;
    try {
      deliverableId = decodeURIComponent(deliverablePreviewMatch[1]);
    } catch {
      sendJson(response, 400, { error: "The deliverable id is malformed." });
      return;
    }
    const events = await context.journal.list();
    const evidence = collectDeliverableEvidence(events, { workspaceRoot: context.workspacePath })
      .find((item) => item.id === deliverableId);
    if (evidence === undefined) {
      sendJson(response, 404, { error: "This deliverable is not recorded in the Journal." });
      return;
    }
    const preview = await readDeliverablePreview(context.workspacePath, evidence);
    if (preview === undefined) {
      sendJson(response, 404, { error: "This deliverable is no longer on disk." });
      return;
    }
    sendJson(response, 200, preview);
  }

  if (method === "GET" && url.pathname === "/api/storage") {
    sendJson(response, 200, await inspectStorage(context.dataDirectory));
    return;
  }
  if (method === "GET" && url.pathname === "/api/voice/transcripts") {
    // Owner-facing recording log: newest dictations with raw, preview and
    // refined text. Read-only; the file lives in the clone home.
    // 面向所有者的录音记录：最新听写的原始、预览与校对文本。只读；文件位于 clone home。
    const limit = parseNonNegativeInteger(url.searchParams.get("limit")) ?? 20;
    sendJson(response, 200, { records: await readVoiceTranscriptLog(context.dataDirectory, Math.min(limit, 200)) });
    return;
  }
  if (method === "POST" && url.pathname === "/api/voice/refine") {
    // The native transcriber posts every final transcript here; the model
    // cleanup and the transcript log both happen server-side.
    // 原生转写器把每段终稿 POST 到这里；模型校对与录音记录都在服务端完成。
    const body = await readJsonBody(request);
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (text.length === 0 || text.length > MAX_VOICE_REFINE_INPUT_CHARS) {
      sendJson(response, 400, { error: `text must be a non-empty string up to ${MAX_VOICE_REFINE_INPUT_CHARS} characters.` });
      return;
    }
    const preview = typeof body.preview === "string" ? body.preview : "";
    const locale = typeof body.locale === "string" ? body.locale : "zh-CN";
    sendJson(response, 200, await refineVoiceTranscript({ text, preview, locale }, { dataDirectory: context.dataDirectory }));
    return;
  }
  if (method === "POST" && url.pathname === "/api/storage/sweep") {
    const body = await readJsonBody(request);
    sendJson(response, 200, await governStorage(context.dataDirectory, {
      dryRun: body.dryRun === true,
      pruneWorkspaceHistory: true,
    }));
    return;
  }

  if (request.method === "GET" && url.pathname === "/") {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    response.end(context.client);
    return;
  }
  if (request.method === "GET" && url.pathname === "/style.css") {
    response.writeHead(200, { "content-type": "text/css; charset=utf-8", "cache-control": "no-store" });
    response.end(context.clientCss);
    return;
  }
  if (request.method === "GET" && url.pathname === "/components.css") {
    response.writeHead(200, { "content-type": "text/css; charset=utf-8", "cache-control": "no-store" });
    response.end(context.componentCss);
    return;
  }
  if (request.method === "GET" && url.pathname === "/tokens.css") {
    response.writeHead(200, { "content-type": "text/css; charset=utf-8", "cache-control": "no-store" });
    response.end(context.tokensCss);
    return;
  }
  if (request.method === "GET" && url.pathname === "/dark-theme.css") {
    response.writeHead(200, { "content-type": "text/css; charset=utf-8", "cache-control": "no-store" });
    response.end(context.darkThemeCss);
    return;
  }
  if (request.method === "GET" && url.pathname === "/command-palette.css") {
    response.writeHead(200, { "content-type": "text/css; charset=utf-8", "cache-control": "no-store" });
    response.end(context.commandPaletteCss);
    return;
  }
  if (request.method === "GET" && url.pathname === "/slash-menu.css") {
    response.writeHead(200, { "content-type": "text/css; charset=utf-8", "cache-control": "no-store" });
    response.end(context.slashMenuCss);
    return;
  }
  if (request.method === "GET" && url.pathname === "/workbench.css") {
    response.writeHead(200, { "content-type": "text/css; charset=utf-8", "cache-control": "no-store" });
    response.end(context.workbenchCss);
    return;
  }
  if (request.method === "GET" && url.pathname === "/redesign.css") {
    response.writeHead(200, { "content-type": "text/css; charset=utf-8", "cache-control": "no-store" });
    response.end(context.redesignCss);
    return;
  }
  if (request.method === "GET" && url.pathname === "/markdown.css") {
    response.writeHead(200, { "content-type": "text/css; charset=utf-8", "cache-control": "no-store" });
    response.end(context.markdownCss);
    return;
  }
  if (request.method === "GET" && url.pathname === "/app.js") {
    response.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
    response.end(context.clientJs);
    return;
  }
  if (request.method === "GET" && url.pathname === "/audit.css") {
    response.writeHead(200, { "content-type": "text/css; charset=utf-8", "cache-control": "no-store" });
    response.end(context.auditCss);
    return;
  }
  if (request.method === "GET" && url.pathname === "/audit.js") {
    response.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
    response.end(context.auditJs);
    return;
  }
  if (request.method === "GET" && url.pathname === "/memory.css") {
    response.writeHead(200, { "content-type": "text/css; charset=utf-8", "cache-control": "no-store" });
    response.end(context.memoryCss);
    return;
  }
  if (request.method === "GET" && url.pathname === "/memory.js") {
    response.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
    response.end(context.memoryJs);
    return;
  }
  if (request.method === "GET" && url.pathname === "/tool-format.js") {
    response.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
    response.end(context.toolFormatJs);
    return;
  }
  if (request.method === "GET" && url.pathname === "/components.js") {
    response.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
    response.end(context.componentJs);
    return;
  }
  if (request.method === "GET" && url.pathname === "/api/dashboard") {
    sendJson(response, 200, await buildDashboard(context.dataDirectory, context.sessions, context.ownerQuestions.list(), () => context.runtimeView.get()));
    return;
  }
  if (request.method === "GET" && url.pathname === "/api/config") {
    // Paths are shown so the owner can find and inspect their own data; no
    // credential value is ever part of this payload. ui.strings follows
    // config.locale so the desktop chrome is not stuck in one language.
    // 展示路径是为了让所有者能找到并检查自己的数据；该响应从不包含任何凭据值。
    // ui.strings 跟随 config.locale，桌面框架文案就不会锁死在一种语言上。
    const config = await context.config.get();
    // The API key is write-only: the settings page learns that one exists, never
    // its value, so a screenshot or a log of this endpoint cannot leak it.
    // 密钥是只写的：设置页只知道存在与否，永远拿不到值，因此这个接口的截图或日志都不会泄漏它。
    sendJson(response, 200, {
      config: publicConfig(config),
      ui: { locale: config.locale, strings: uiStrings(config.locale) },
      paths: {
        dataDirectory: context.paths.dataDirectory,
        configFile: context.paths.configFile,
        providersFile: context.paths.providersFile,
        memoryDirectory: join(context.dataDirectory, "memory"),
        outcomesDirectory: context.paths.outcomesDirectory,
      },
    });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/mobile/whatsapp") {
    sendJson(response, 200, { status: await context.whatsappSetup.status() });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/mobile/whatsapp/binding") {
    const body = await readJsonBody(request);
    const input: Record<string, string> = {};
    for (const key of ["accessToken", "phoneNumberId", "verifyToken", "appSecret", "allowedNumbers", "graphVersion"]) {
      if (typeof body[key] === "string") input[key] = body[key];
    }
    try {
      sendJson(response, 200, { status: await context.whatsappSetup.saveBinding(input) });
    } catch (error: unknown) {
      if (error instanceof WhatsAppBindingInputError) {
        sendJson(response, 400, { error: error.message });
        return;
      }
      throw error;
    }
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/mobile/whatsapp/bridge/start") {
    await context.whatsappSetup.startBridge();
    sendJson(response, 200, { status: await context.whatsappSetup.status() });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/mobile/whatsapp/bridge/stop") {
    await context.whatsappSetup.stopBridge();
    sendJson(response, 200, { status: await context.whatsappSetup.status() });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/mobile/whatsapp/tunnel/start") {
    sendJson(response, 200, { status: await context.whatsappSetup.startTunnel() });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/mobile/whatsapp/tunnel/stop") {
    sendJson(response, 200, { status: await context.whatsappSetup.stopTunnel() });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/mobile/whatsapp/tunnel/install") {
    const body = await readJsonBody(request);
    if (body.acknowledgeInstall !== true) {
      sendJson(response, 400, { error: "安装 cloudflared 需要明确确认。" });
      return;
    }
    const result = await context.whatsappSetup.installCloudflared();
    sendJson(response, 200, { ...result, status: await context.whatsappSetup.status() });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/mobile/whatsapp/verify") {
    sendJson(response, 200, {
      profile: await context.whatsappSetup.verifyCloudCredentials(),
      status: await context.whatsappSetup.status(),
    });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/options") {
    const current = await context.config.get();
    const mainProfiles = (current.modelProfiles ?? []).filter((profile) => profileSupportsUse(profile, "main"));
    const piModels = mainProfiles.length > 0
      ? profileModelOptions(mainProfiles)
      : await listMainAgentModels().catch(() => []);
    sendJson(response, 200, {
      mainAgentModel: current.mainAgentModel,
      mainAgentEffort: current.mainAgentEffort,
      effortLevels: EFFORT_LEVELS,
      models: piModels,
    });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/mentions") {
    const rawQuery = (url.searchParams.get("q") ?? "").trim().slice(0, 80);
    const query = rawQuery.toLowerCase();
    try {
      const roots = await readSearchRoots({
        dataDirectory: context.dataDirectory,
        workspacePath: context.workspacePath,
        ...(rawQuery.length === 0 ? {} : { query: rawQuery }),
      }, homedir());
      const mentions: Array<{ path: string; value: string; root: string; rootNote: string }> = [];
      for (const root of roots.slice(0, 4)) {
        const found = await runTool("find_files", { pattern: "**/*", path: root.path, maxResults: 1_000 }, { cwd: root.path });
        if (found.isError) continue;
        for (const line of found.text.split("\n")) {
          const relativePath = line.trim();
          if (relativePath.length === 0 || relativePath.startsWith("(")) continue;
          if (query.length > 0 && !relativePath.toLowerCase().includes(query)) continue;
          mentions.push({
            path: relativePath,
            value: root.note === "workspace" ? relativePath : join(root.path, relativePath),
            root: root.path,
            rootNote: root.note,
          });
          if (mentions.length >= 30) break;
        }
        if (mentions.length >= 30) break;
      }
      sendJson(response, 200, {
        roots: roots.map((root) => ({ path: root.path, note: root.note })),
        mentions,
      });
    } catch (error: unknown) {
      sendJson(response, 500, { error: error instanceof Error ? error.message : "The file mention search failed." });
    }
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/mentions/snapshot") {
    // The snapshot reuses the mention roots and the attachment text rules, so a
    // mention cannot read outside the folders the mention list can see.
    // 快照复用提及根目录与附件文本规则，因此提及不能读取提及列表之外的位置。
    const requestedRoot = (url.searchParams.get("root") ?? "").trim();
    const relativePath = (url.searchParams.get("path") ?? "").trim();
    const home = homedir();
    const refuse = (status: number, error: string, code?: string): void => {
      sendJson(response, status, code === undefined ? { error } : { error, code });
    };
    if (requestedRoot.length === 0 || relativePath.length === 0 || requestedRoot.length > 4_096 || relativePath.length > 512) {
      refuse(400, "A root and a relative path are required.");
      return;
    }
    if (isAbsolute(relativePath) || relativePath.includes("\u0000") || relativePath.split(/[\\/]/).includes("..")) {
      refuse(400, "The path must stay inside the selected root.");
      return;
    }
    try {
      const roots = await readSearchRoots({
        dataDirectory: context.dataDirectory,
        workspacePath: context.workspacePath,
      }, home);
      const canonicalRoot = canonicalPath(requestedRoot, home);
      const root = roots.find((candidate) => canonicalPath(candidate.path, home) === canonicalRoot);
      if (root === undefined) {
        refuse(403, "That folder is not a workspace or learned read folder.");
        return;
      }
      const resolvedRoot = canonicalPath(root.path, home);
      const target = canonicalPath(join(resolvedRoot, relativePath), home);
      if (target !== resolvedRoot && !target.startsWith(`${resolvedRoot}${sep}`)) {
        refuse(403, "The file is outside the selected root.");
        return;
      }
      if (isForbiddenPath(target, home)) {
        refuse(403, "The file is in a protected location.");
        return;
      }
      const info = await stat(target);
      if (!info.isFile()) {
        refuse(400, "Only regular files can be attached.");
        return;
      }
      const name = basename(target);
      const binaryDocument = binaryDocumentMime(name);
      const imageCandidate = /\.(?:png|jpe?g|gif|webp|bmp|tiff?|heic|heif|avif)$/i.test(name);
      const sizeLimit = binaryDocument !== undefined || imageCandidate ? 10_000_000 : 1_000_000;
      if (info.size > sizeLimit) {
        refuse(413, binaryDocument !== undefined || imageCandidate
          ? "The file is larger than 10 MB; only its path was inserted."
          : "The file is larger than 1 MB; only its path was inserted.");
        return;
      }
      if (binaryDocument !== undefined || imageCandidate) {
        const bytes = await readFile(target);
        const imageMime = imageCandidate ? imageMimeFromBytes(bytes) : undefined;
        const mimeType = binaryDocument ?? imageMime;
        if (mimeType === undefined) {
          refuse(415, `Attachment ${relativePath} does not look like a supported document or image.`);
          return;
        }
        const binaries = binaryDocument !== undefined
          ? (() => {
              const parsed = parseAttachments([{ kind: "document", name, mimeType: binaryDocument, data: bytes.toString("base64") }]);
              return parsed.ok ? parsed.binaryDocuments : undefined;
            })()
          : [{
              type: "binary-document" as const,
              name,
              mimeType,
              data: bytes.toString("base64"),
            }];
        if (binaries === undefined) {
          refuse(415, `Attachment ${relativePath} does not look like a ${mimeType} file.`);
          return;
        }
        const extraction = await extractBinaryDocuments(binaries, { remainingCharacters: MAX_DOCUMENT_CHARACTERS });
        if (!extraction.ok) {
          refuse(415, extraction.error, extraction.code);
          return;
        }
        const document = extraction.documents[0];
        if (document === undefined) {
          refuse(415, "The file has no extractable text; only its path was inserted.");
          return;
        }
        sendJson(response, 200, {
          path: relativePath,
          name: `${document.name}.txt`,
          displayName: document.name,
          mimeType: "text/plain",
          text: document.text,
          bytes: Buffer.byteLength(document.text, "utf8"),
          truncated: document.truncated === true,
          extracted: true,
        });
        return;
      }
      // The workbench viewer reads ordinary text files, not just attachment
      // documents: dotfiles such as `.gitignore` and extensionless files like
      // `Dockerfile` must open too. A NUL byte in the first block is the
      // binary signal; everything else is shown as UTF-8 text.
      // 工作台查看器读取普通文本文件，而不只是附件文档：`.gitignore` 这类点文件与
      // `Dockerfile` 这类无扩展名文件也必须能打开。前 8KB 中的 NUL 字节是二进制信号，
      // 其余一律按 UTF-8 文本展示。
      const buffer = await readFile(target);
      if (buffer.subarray(0, 8192).includes(0)) {
        refuse(415, "The file is not a supported text document.");
        return;
      }
      const text = buffer.toString("utf8");
      const truncated = text.length > MAX_DOCUMENT_CHARACTERS;
      sendJson(response, 200, {
        path: relativePath,
        name,
        mimeType: "text/plain",
        text: truncated ? text.slice(0, MAX_DOCUMENT_CHARACTERS) : text,
        bytes: Buffer.byteLength(text, "utf8"),
        truncated,
        extracted: false,
      });
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        refuse(404, "The file no longer exists.");
        return;
      }
      refuse(500, error instanceof Error ? error.message : "The file snapshot read failed.");
    }
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/workbench/changes") {
    // Read-only repository context for the side panel: the same git tools the
    // Agent uses, clipped so a large diff cannot flood the workbench.
    // 工作台的只读仓库上下文：复用 Agent 使用的 git 工具，并截断以免大 diff 淹没工作台。
    const limit = 60_000;
    const clip = (text: string): { text: string; truncated: boolean } => (
      text.length > limit ? { text: `${text.slice(0, limit)}\n…`, truncated: true } : { text, truncated: false }
    );
    try {
      const [status, working, staged, log] = await Promise.all([
        runTool("git_status", {}, { cwd: context.workspacePath }),
        runTool("git_diff", {}, { cwd: context.workspacePath }),
        runTool("git_diff", { staged: true }, { cwd: context.workspacePath }),
        runTool("git_log", { limit: 12 }, { cwd: context.workspacePath }),
      ]);
      if (status.isError) {
        sendJson(response, 200, {
          available: false,
          reason: status.text,
          status: "",
          diff: "",
          stagedDiff: "",
          log: "",
          truncated: false,
        });
        return;
      }
      const workingClip = clip(working.text);
      const stagedClip = clip(staged.text);
      const logClip = clip(log.text);
      sendJson(response, 200, {
        available: true,
        reason: "",
        status: status.text,
        diff: workingClip.text,
        stagedDiff: stagedClip.text,
        log: logClip.text,
        truncated: workingClip.truncated || stagedClip.truncated || logClip.truncated,
      });
    } catch (error: unknown) {
      sendJson(response, 500, { error: error instanceof Error ? error.message : "The workbench changes could not be read." });
    }
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/workbench/traces") {
    try {
      const view = await loadRuntimeView(context.dataDirectory);
      const deletedRunIds = await context.sessions.deletedRunIds();
      const deletedConversationIds = new Set((await context.sessions.deletedConversations()).map((entry) => entry.id));
      const derived = mainAgentRunConversations(view.events);
      const runs = view.runs
        .filter((run) => !deletedRunIds.has(run.id) && !deletedConversationIds.has(derived.get(run.id) ?? ""))
        .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))
        .slice(0, 20)
        .map((run) => ({
          runId: run.id,
          title: view.tasks[run.taskId]?.title ?? "未命名任务",
          status: run.status,
          updatedAt: run.updatedAt,
        }));
      sendJson(response, 200, { runs });
    } catch (error: unknown) {
      sendJson(response, 500, { error: error instanceof Error ? error.message : "The workbench traces could not be read." });
    }
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/workbench/commands") {
    // Read-only command surface: the owner allowlist and recent command
    // activity, never an execution path. No worker or MCP tool is invoked.
    // 只读命令面板：只展示所有者白名单与最近命令活动，不提供执行路径，也不调用 Worker 或 MCP 工具。
    try {
      const allowlist = readWorkbenchCommandAllowlist(context.dataDirectory, context.workspacePath);
      const events = await context.journal.list();
      sendJson(response, 200, {
        available: allowlist.available,
        reason: allowlist.reason,
        commands: allowlist.commands,
        recent: summarizeWorkbenchCommands(events),
      });
    } catch (error: unknown) {
      sendJson(response, 500, { error: error instanceof Error ? error.message : "The workbench commands could not be read." });
    }
    return;
  }

  const changeMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/(undo|redo|recover)$/);
  const rejectChangesMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/reject-changes$/);
  if (method === "POST" && rejectChangesMatch) {
    const runId = decodeURIComponent(rejectChangesMatch[1]);
    const body = await readJsonBody(request);
    if (Object.keys(body).some(key => key !== "note") || (body.note !== undefined && typeof body.note !== "string")) {
      sendJson(response, 400, { error: "note 必须是字符串。" });
      return;
    }
    try {
      const currentEvents = await context.journal.list();
      const currentStatus = currentEvents.filter(event => event.runId === runId && event.type === "run.status_changed").at(-1)?.payload as { status?: string } | undefined;
      if (currentStatus?.status === "waiting_review") {
        await reviewQueryRun(context.dataDirectory, runId, "reject", { workspacePath: context.workspacePath });
      }
      const result = await rejectRunAndUndo(context.journal, context.dataDirectory, runId, body.note);
      const events = await context.journal.list();
      sendJson(response, 200, { ...result, diff: await recordedRunDiff(context.dataDirectory, runId, events) });
    } catch (error) {
      sendJson(response, error instanceof Error && error.message === "Unknown run." ? 404 : 409, { error: error instanceof Error ? error.message : "操作失败。" });
    }
    return;
  }
  if (method === "POST" && changeMatch) {
    const runId = decodeURIComponent(changeMatch[1]);
    const action = changeMatch[2];
    const body = await readJsonBody(request);
    if ((action !== "undo" && action !== "redo" && action !== "recover")
      || Object.keys(body).some(key => key !== "revision" && key !== "fileId")
      || typeof body.revision !== "number" || !Number.isSafeInteger(body.revision) || body.revision < 1
      || (body.fileId !== undefined && (typeof body.fileId !== "number" || !Number.isSafeInteger(body.fileId) || body.fileId < 1))) {
      sendJson(response, 400, { error: "需要有效的改动版本和可选文件编号。" });
      return;
    }
    const events = await (context.journal.listForRun?.(runId) ?? context.journal.list());
    if (!events.some(event => event.type === "run.created" && event.runId === runId)) {
      sendJson(response, 404, { error: "Unknown run." });
      return;
    }
    try {
      await applyRunChange(context.dataDirectory, runId, events, action, body.revision, body.fileId);
      sendJson(response, 200, await recordedRunDiff(context.dataDirectory, runId, events));
    } catch (error) {
      const conflict = error instanceof ChangeConflict || (error instanceof Error && error.name === "TimeoutError");
      sendJson(response, conflict ? 409 : 500, { error: error instanceof ChangeConflict ? error.message : "文件忙或操作中断，请刷新并核对每个文件的状态。" });
    }
    return;
  }

  const runDiffMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/diff$/);
  if (request.method === "GET" && runDiffMatch?.[1] !== undefined) {
    // Files this run wrote, compared with the current git working tree.
    // 该 Run 写入过的文件，与当前 git 工作区比较。
    const runId = decodeURIComponent(runDiffMatch[1]);
    try {
      const events = await context.journal.list();
      const run = events.find((event) => event.type === "run.created" && event.runId === runId);
      if (run === undefined) {
        sendJson(response, 404, { error: "Unknown run." });
        return;
      }
      const recorded = await recordedRunDiff(context.dataDirectory, runId, events);
      if (recorded) {
        sendJson(response, 200, recorded);
        return;
      }
      const home = homedir();
      const workspaceRoot = canonicalPath(context.workspacePath, home);
      const candidates: string[] = [];
      const addCandidate = (value: unknown): void => {
        if (typeof value !== "string") return;
        const raw = value.trim();
        if (raw.length === 0 || raw.length > 500 || raw.includes("\n") || raw.includes("://")) return;
        if (!candidates.includes(raw)) candidates.push(raw);
      };
      for (const event of events) {
        if (event.runId !== runId) continue;
        const payload = asRecord(event.payload);
        if (event.type === "agent.tool_started") {
          const tool = typeof payload.tool === "string" ? payload.tool : "";
          if (!/write|edit|patch|create|delete|move|rename/i.test(tool)) continue;
          const summary = typeof payload.inputSummary === "string" ? payload.inputSummary.trim() : "";
          if (summary.length === 0) continue;
          try {
            const parsed = asRecord(JSON.parse(summary));
            addCandidate(parsed.path ?? parsed.file ?? parsed.target ?? parsed.filename);
          } catch {
            // A non-JSON summary cannot be trusted to name a path. 非 JSON 摘要无法可信地点名路径。
          }
        } else if (event.type === "evidence.recorded") {
          addCandidate(payload.locator);
        }
      }
      const relativePaths: string[] = [];
      for (const candidate of candidates) {
        const absolute = candidate.startsWith("/") || candidate.startsWith("~")
          ? canonicalPath(candidate, home)
          : canonicalPath(join(workspaceRoot, candidate), home);
        if (absolute !== workspaceRoot && !absolute.startsWith(`${workspaceRoot}${sep}`)) continue;
        if (isForbiddenPath(absolute, home)) continue;
        const relativePath = relative(workspaceRoot, absolute);
        if (relativePath.length === 0 || relativePath.startsWith("..") || relativePaths.includes(relativePath)) continue;
        relativePaths.push(relativePath);
        if (relativePaths.length >= 20) break;
      }
      const statusResult = await runTool("git_status", {}, { cwd: context.workspacePath });
      if (statusResult.isError) {
        sendJson(response, 200, { runId, available: false, reason: statusResult.text, files: [], truncated: false });
        return;
      }
      const statusByPath = new Map<string, string>();
      for (const line of statusResult.text.split("\n")) {
        if (line.length < 4 || line.startsWith("## ")) continue;
        const code = line.slice(0, 2).trim();
        let statusPath = line.slice(3).trim();
        const arrow = statusPath.indexOf(" -> ");
        if (arrow >= 0) statusPath = statusPath.slice(arrow + 4);
        if (statusPath.startsWith("\"") && statusPath.endsWith("\"")) {
          try {
            statusPath = JSON.parse(statusPath) as string;
          } catch {
            // Keep the raw path when it is not a JSON string. 不是 JSON 字符串时保留原路径。
          }
        }
        if (statusPath.length > 0) statusByPath.set(statusPath, code);
      }
      const limit = 40_000;
      const clip = (text: string): { text: string; truncated: boolean } => (
        text.length > limit ? { text: `${text.slice(0, limit)}\n…`, truncated: true } : { text, truncated: false }
      );
      const patchOnly = (text: string): string => {
        const trimmed = text.trim();
        if (trimmed.length === 0 || trimmed === "(no output)") return "";
        const patchStart = trimmed.indexOf("diff --git ");
        return patchStart >= 0 ? trimmed.slice(patchStart) : trimmed;
      };
      const files: Array<{ path: string; status: string; diff: string; stagedDiff: string; untracked: boolean; truncated: boolean }> = [];
      let anyTruncated = false;
      for (const relativePath of relativePaths) {
        const statusPath = statusByPath.has(relativePath)
          ? relativePath
          : [...statusByPath.keys()].find((key) => key.endsWith(`/${relativePath}`));
        if (statusPath === undefined) continue;
        const status = statusByPath.get(statusPath) ?? "";
        const untracked = status === "??";
        const [working, staged] = untracked
          ? [{ text: "", isError: false }, { text: "", isError: false }]
          : await Promise.all([
            runTool("git_diff", { file: statusPath }, { cwd: context.workspacePath }),
            runTool("git_diff", { staged: true, file: statusPath }, { cwd: context.workspacePath }),
          ]);
        const workingClip = clip(patchOnly(working.text));
        const stagedClip = clip(patchOnly(staged.text));
        const truncated = workingClip.truncated || stagedClip.truncated;
        anyTruncated = anyTruncated || truncated;
        files.push({ path: relativePath, status, diff: workingClip.text, stagedDiff: stagedClip.text, untracked, truncated });
      }
      sendJson(response, 200, { runId, source: "workspace", available: true, reason: "", files, truncated: anyTruncated });
    } catch (error: unknown) {
      sendJson(response, 500, { error: error instanceof Error ? error.message : "The run diff could not be read." });
    }
    return;
  }

  if (request.method === "PATCH" && url.pathname === "/api/config") {
    const body = await readJsonBody(request);
    // The setting is gone, not hidden. An old client that still sends it gets
    // an explicit refusal instead of a silent no-op.
    // 这个设置已被移除，而不是被隐藏。仍然发送它的旧客户端会得到明确拒绝，而不是静默无效。
    if ("workspacePath" in body) {
      sendJson(response, 400, { error: "The working-directory setting was removed; a step names its own write targets." });
      return;
    }
    const update: {
      locale?: "zh-CN" | "en";
      simpleExperience?: import("./config/clone-config.ts").SimpleExperienceConfig;
      mainAgentModel?: string;
      mainAgentEffort?: string | undefined;
      mainAgentBaseUrl?: string;
      mainAgentApiKey?: string;
      maxConcurrentWorkers?: number;
      maxConcurrentMainAgents?: number;
      modelProfiles?: import("./config/clone-config.ts").ModelProfile[];
      contextWindow?: number;
      modelContextWindows?: Record<string, number>;
    } = {};
    if (body.locale === "zh-CN" || body.locale === "en") update.locale = body.locale;
    if ("simpleExperience" in body) {
      if (typeof body.simpleExperience !== "object" || body.simpleExperience === null || Array.isArray(body.simpleExperience)) {
        sendJson(response, 400, { error: "simpleExperience must be an object of feature flags." });
        return;
      }
      const raw = body.simpleExperience as Record<string, unknown>;
      const flag = (key: string, fallback: boolean): boolean => typeof raw[key] === "boolean" ? raw[key] as boolean : fallback;
      update.simpleExperience = {
        voiceAutoSend: flag("voiceAutoSend", true),
        schedules: flag("schedules", false),
        workbench: flag("workbench", false),
        mobile: flag("mobile", false),
        memory: flag("memory", false),
        advanced: flag("advanced", false),
      };
    }
    if ("mainAgentModel" in body) {
      if (typeof body.mainAgentModel !== "string") {
        sendJson(response, 400, { error: "mainAgentModel must be a string (empty clears it)." });
        return;
      }
      update.mainAgentModel = body.mainAgentModel.trim();
    }
    if ("mainAgentBaseUrl" in body) {
      if (typeof body.mainAgentBaseUrl !== "string") {
        sendJson(response, 400, { error: "mainAgentBaseUrl must be a string (empty clears it)." });
        return;
      }
      const value = body.mainAgentBaseUrl.trim();
      // A typo in the scheme would fail every turn silently; refuse it here,
      // where the owner can still see the field they typed.
      // 协议拼错会让每个回合静默失败；在这里拒绝，所有者还能看到自己输入的字段。
      if (value.length > 0 && !/^https?:\/\/[^\s]+$/.test(value)) {
        sendJson(response, 400, { error: "mainAgentBaseUrl must start with http:// or https://." });
        return;
      }
      update.mainAgentBaseUrl = value;
    }
    if ("mainAgentApiKey" in body) {
      if (typeof body.mainAgentApiKey !== "string") {
        sendJson(response, 400, { error: "mainAgentApiKey must be a string (empty clears it)." });
        return;
      }
      update.mainAgentApiKey = body.mainAgentApiKey.trim();
    }
    if ("mainAgentEffort" in body) {
      if (body.mainAgentEffort === "" || body.mainAgentEffort === null) update.mainAgentEffort = undefined;
      else {
        const effort = normalizeEffort(body.mainAgentEffort);
        if (effort === undefined) {
          sendJson(response, 400, { error: `mainAgentEffort must be a name of at most ${MAX_EFFORT_LENGTH} characters (empty clears it).` });
          return;
        }
        update.mainAgentEffort = effort;
      }
    }
    if ("maxConcurrentWorkers" in body) {
      const value = body.maxConcurrentWorkers;
      if (value === 0 || value === null) update.maxConcurrentWorkers = 0;
      else if (typeof value === "number" && Number.isFinite(value) && value > 0) update.maxConcurrentWorkers = Math.trunc(value);
      else {
        sendJson(response, 400, { error: "maxConcurrentWorkers must be a non-negative number (0 means auto)." });
        return;
      }
    }
    if ("maxConcurrentMainAgents" in body) {
      const value = body.maxConcurrentMainAgents;
      if (value === 0 || value === null) update.maxConcurrentMainAgents = 0;
      else if (typeof value === "number" && Number.isFinite(value) && value > 0) update.maxConcurrentMainAgents = Math.trunc(value);
      else {
        sendJson(response, 400, { error: "maxConcurrentMainAgents must be a non-negative number (0 means auto)." });
        return;
      }
    }
    if ("modelProfiles" in body) {
      const invalid = validateModelProfiles(body.modelProfiles);
      if (invalid !== undefined) {
        sendJson(response, 400, { error: invalid });
        return;
      }
      update.modelProfiles = body.modelProfiles === null
        ? []
        : normalizeModelProfiles(body.modelProfiles) ?? [];
    }
    if ("contextWindow" in body) {
      const invalid = validateContextWindow(body.contextWindow);
      if (invalid !== undefined) {
        sendJson(response, 400, { error: invalid });
        return;
      }
      update.contextWindow = body.contextWindow === null || body.contextWindow === 0 ? 0 : body.contextWindow as number;
    }
    if ("modelContextWindows" in body) {
      const invalid = validateModelContextWindows(body.modelContextWindows);
      if (invalid !== undefined) {
        sendJson(response, 400, { error: invalid });
        return;
      }
      if (body.modelContextWindows === null || body.modelContextWindows === undefined) {
        update.modelContextWindows = {};
      } else {
        const cleaned: Record<string, number> = {};
        for (const [model, value] of Object.entries(body.modelContextWindows as Record<string, number>)) {
          cleaned[model.trim()] = value;
        }
        update.modelContextWindows = cleaned;
      }
    }
    if (Object.keys(update).length === 0) {
      sendJson(response, 400, { error: "Provide a locale, simpleExperience, mainAgentModel, mainAgentEffort, mainAgentBaseUrl, mainAgentApiKey, maxConcurrentWorkers, maxConcurrentMainAgents, modelProfiles, contextWindow, or modelContextWindows to change." });
      return;
    }
    const config = await context.config.update({
      ...update,
      ...(update.contextWindow === 0 ? { contextWindow: undefined } : {}),
    });
    // The pin is re-read on every dispatch, so this refresh is belt-and-braces;
    // it also makes an auto-mode change visible immediately in capacity reads.
    // 每次派发都会重新读取固定值，因此这里刷新只是双保险；它也自动模式的变化立即体现在
    // 容量读取中。
    await context.refreshCapacityPin().catch(() => undefined);
    sendJson(response, 200, { config: publicConfig(config) });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/model-providers") {
    const current = await context.config.get();
    const visible = publicConfig(current);
    sendJson(response, 200, {
      providers: MODEL_PROVIDER_PRESETS,
      profiles: Array.isArray(visible.modelProfiles) ? visible.modelProfiles : [],
    });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/model-providers/discover") {
    const body = await readJsonBody(request);
    if (body.apiKey !== undefined && typeof body.apiKey !== "string") {
      sendJson(response, 400, { error: "apiKey must be a string when provided." });
      return;
    }
    const resolved = resolveDiscoveryProvider(body.providerId, body.baseUrl);
    if (!resolved.ok) {
      sendJson(response, 400, { error: resolved.error });
      return;
    }
    const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
    const discovered = await fetchProviderModels(
      resolved.provider.baseUrl,
      apiKey.length > 0 ? apiKey : undefined,
    );
    if (!discovered.ok) {
      sendJson(response, discovered.status, { error: discovered.error });
      return;
    }
    sendJson(response, 200, {
      provider: {
        id: resolved.provider.id,
        name: resolved.provider.name,
        baseUrl: resolved.provider.baseUrl,
      },
      models: discovered.models,
    });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/model-providers/connect") {
    const body = await readJsonBody(request);
    if (body.baseUrl === undefined || typeof body.baseUrl !== "string" || body.baseUrl.trim().length === 0) {
      sendJson(response, 400, { error: "请填写接口地址（Base URL）。" });
      return;
    }
    if (!isHttpBaseUrl(body.baseUrl)) {
      sendJson(response, 400, { error: "接口地址必须以 http:// 或 https:// 开头，且不能包含空格。" });
      return;
    }
    if (typeof body.model !== "string" || body.model.trim().length === 0) {
      sendJson(response, 400, { error: "请选择一个模型（model 不能为空）。" });
      return;
    }
    if (body.label !== undefined && typeof body.label !== "string") {
      sendJson(response, 400, { error: "label must be a string when provided." });
      return;
    }
    if (body.apiKey !== undefined && typeof body.apiKey !== "string") {
      sendJson(response, 400, { error: "apiKey must be a string when provided." });
      return;
    }
    if (body.models !== undefined) {
      if (!Array.isArray(body.models) || body.models.length > 200
        || body.models.some((entry) => typeof entry !== "string" || entry.trim().length === 0)) {
        sendJson(response, 400, { error: "models must be an array of at most 200 non-empty model ids." });
        return;
      }
    }
    const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
    if (/[\r\n]/.test(apiKey)) {
      sendJson(response, 400, { error: "API Key 格式无效。" });
      return;
    }
    const profileId = safeProviderProfileId(body.providerId);
    const preset = providerPreset(profileId);
    const baseUrl = normalizeBaseUrl(body.baseUrl);
    const model = body.model.trim();
    const label = (typeof body.label === "string" ? body.label.trim() : "") || preset?.name || profileId;
    const profile: ModelProfile = {
      id: profileId,
      label,
      baseUrl,
      ...(apiKey.length === 0 ? {} : { apiKey }),
      model,
      models: normalizeProfileModels(body.models, model),
      uses: ["main", "worker"],
      enabled: true,
    };
    const current = await context.config.get();
    const profiles = [profile, ...(current.modelProfiles ?? []).filter((entry) => entry.id !== profile.id)];
    const config = await context.config.update({
      modelProfiles: profiles,
      ...profileLegacyFields(profile),
    });
    sendJson(response, 200, { config: publicConfig(config), profile: publicProfile(profile) });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/model-providers/import-magpie") {
    const body = await readJsonBody(request);
    if (body.baseUrl !== undefined && typeof body.baseUrl !== "string") {
      sendJson(response, 400, { error: "baseUrl must be a string when provided." });
      return;
    }
    if (body.apiKey !== undefined && typeof body.apiKey !== "string") {
      sendJson(response, 400, { error: "apiKey must be a string when provided." });
      return;
    }
    const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
    if (/[\r\n]/.test(apiKey)) {
      sendJson(response, 400, { error: "API Key 格式无效。" });
      return;
    }
    const requestedBase = typeof body.baseUrl === "string" ? normalizeBaseUrl(body.baseUrl) : "";
    let baseUrl = "";
    let models: Array<{ id: string; label?: string }> = [];
    if (requestedBase.length > 0) {
      if (!isHttpBaseUrl(requestedBase)) {
        sendJson(response, 400, { error: "Magpie 接口地址必须以 http:// 或 https:// 开头，且不能包含空格。" });
        return;
      }
      const discovered = await fetchProviderModels(requestedBase, apiKey.length > 0 ? apiKey : undefined);
      if (!discovered.ok) {
        sendJson(response, discovered.status, { error: discovered.error });
        return;
      }
      baseUrl = requestedBase;
      models = discovered.models;
    } else {
      const gateway = await inspectMagpieGateway();
      if (!gateway.running) {
        sendJson(response, 409, {
          error: gateway.error
            ? `Magpie 网关不可用：${gateway.error}`
            : "Magpie 网关未运行，请先启动 Magpie 后再导入。",
        });
        return;
      }
      const hasCompatibilityFlags = gateway.models.some((entry) => typeof entry.compatible === "boolean");
      const usable = hasCompatibilityFlags
        ? gateway.models.filter((entry) => entry.compatible === true)
        : gateway.models;
      models = parseProviderModelList({ data: usable.map((entry) => ({ id: entry.id, name: entry.name })) });
      if (models.length === 0) {
        sendJson(response, 409, { error: "Magpie 当前没有可用的兼容模型，请先在 Magpie 中检查订阅和模型配置。" });
        return;
      }
      baseUrl = gateway.endpoint;
    }
    if (models.length === 0) {
      sendJson(response, 409, { error: "没有可导入的模型。" });
      return;
    }
    const firstModel = models[0]!.id;
    const profile: ModelProfile = {
      id: "magpie",
      label: "Magpie",
      baseUrl,
      ...(apiKey.length === 0 ? {} : { apiKey }),
      model: firstModel,
      models: models.map((entry) => entry.id),
      uses: ["main", "worker"],
      enabled: true,
    };
    const current = await context.config.get();
    const profiles = [profile, ...(current.modelProfiles ?? []).filter((entry) => entry.id !== "magpie")];
    const config = await context.config.update({
      modelProfiles: profiles,
      ...profileLegacyFields(profile),
    });
    sendJson(response, 200, {
      config: publicConfig(config),
      profile: publicProfile(profile),
      imported: models.length,
      models,
    });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/model-providers/select") {
    const body = await readJsonBody(request);
    if (typeof body.profileId !== "string" || body.profileId.trim().length === 0) {
      sendJson(response, 400, { error: "profileId is required." });
      return;
    }
    if (body.model !== undefined && (typeof body.model !== "string" || body.model.trim().length === 0)) {
      sendJson(response, 400, { error: "model must be a non-empty string when provided." });
      return;
    }
    const profileId = body.profileId.trim();
    const current = await context.config.get();
    const existing = (current.modelProfiles ?? []).find((entry) => entry.id === profileId);
    if (existing === undefined) {
      sendJson(response, 404, { error: `找不到模型连接 "${profileId}"。` });
      return;
    }
    const selectedModel = typeof body.model === "string" ? body.model.trim() : existing.model;
    const available = existing.models !== undefined && existing.models.length > 0 ? existing.models : [existing.model];
    if (!available.includes(selectedModel)) {
      sendJson(response, 400, {
        error: `模型 "${selectedModel}" 不属于连接 "${profileId}" 的可用模型列表。`,
      });
      return;
    }
    const updated: ModelProfile = { ...existing, model: selectedModel };
    const profiles = [updated, ...(current.modelProfiles ?? []).filter((entry) => entry.id !== profileId)];
    const config = await context.config.update({
      modelProfiles: profiles,
      ...profileLegacyFields(updated),
    });
    sendJson(response, 200, { config: publicConfig(config), profile: publicProfile(updated) });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/model-accounts") {
    const current = await context.config.get();
    const visible = publicConfig(current);
    const platforms = await detectModelAccounts({ home: context.homeDirectory, env: process.env });
    sendJson(response, 200, {
      platforms,
      providers: MODEL_PROVIDER_PRESETS,
      profiles: Array.isArray(visible.modelProfiles) ? visible.modelProfiles : [],
    });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/model-accounts/import") {
    const body = await readJsonBody(request);
    const kind = body.kind === "subscription" ? "subscription" : "api";
    const result = await importModelAccount(body.platform, { home: context.homeDirectory, env: process.env, kind });
    if (!result.ok || result.profile === undefined) {
      sendJson(response, result.status ?? 409, {
        error: result.error ?? "导入失败。",
        ...(result.detection === undefined ? {} : { detection: result.detection }),
      });
      return;
    }
    const profile = result.profile;
    const current = await context.config.get();
    const profiles = [profile, ...(current.modelProfiles ?? []).filter((entry) => entry.id !== profile.id)];
    const config = await context.config.update({
      modelProfiles: profiles,
      ...profileLegacyFields(profile),
    });
    const platforms = await detectModelAccounts({ home: context.homeDirectory, env: process.env });
    sendJson(response, 200, {
      config: publicConfig(config),
      profile: publicProfile(profile),
      detection: result.detection,
      platforms,
    });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/settings/providers") {
    // One in-process provider; the CLI recipe list no longer exists.
    // 只有进程内的 Provider；CLI 配方列表已不存在。
    sendJson(response, 200, { providers: [], userDefined: [] });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/gateways") {
    // This is a loopback-only capability probe. It intentionally returns no
    // credential material and does not write Magpie's own configuration.
    // 这只是回环能力探测：刻意不返回任何凭据，也不改写 Magpie 自己的配置。
    const gateway = await inspectMagpieGateway();
    const piModels = gateway.running
      ? new Set((await listMainAgentModels("magpie").catch(() => [])).map((model) => model.id))
      : new Set<string>();
    sendJson(response, 200, {
      gateways: [{
        ...gateway,
        models: gateway.models.map((model) => ({
          ...model,
          compatible: piModels.has(model.id),
        })),
        compatibleModelCount: piModels.size === 0
          ? 0
          : gateway.models.filter((model) => piModels.has(model.id)).length,
      }],
    });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/gateways/magpie/apply") {
    const body = await readJsonBody(request);
    if (typeof body.model !== "string") {
      sendJson(response, 400, { error: "Provide a Magpie model id to apply." });
      return;
    }
    const modelId = body.model.trim().replace(/^magpie\//, "");
    if (modelId.length === 0) {
      sendJson(response, 200, { config: publicConfig(await context.config.update({ mainAgentModel: "" })) });
      return;
    }
    const gateway = await inspectMagpieGateway();
    if (!gateway.running) {
      sendJson(response, 409, { error: gateway.error ?? "Magpie gateway is not running." });
      return;
    }
    if (!gateway.models.some((model) => model.id === modelId)) {
      sendJson(response, 400, { error: `Magpie does not expose the model "${modelId}".` });
      return;
    }
    const reference = mainAgentModelReference(modelId);
    try {
      // The gateway's own catalog is the capability check: writing a model the
      // endpoint does not serve would turn a settings success into a later chat failure.
      // 网关自己的目录就是能力校验：写入端点不提供的模型，会把设置成功变成之后的对话失败。
      if (!(await listMainAgentModelIds("magpie")).includes(modelId)) {
        sendJson(response, 409, {
          error: `Magpie is running, but it does not expose "${modelId}". Sync the model in Magpie, then retry.`,
        });
        return;
      }
      // Applying a gateway model also pins the endpoint and the profile: the
      // model id alone was not enough for an app whose environment is empty,
      // and the runtime resolves the first main-capable profile — writing only
      // the legacy mainAgentModel would leave another profile (for example a
      // Codex config that points at Magpie) as the next turn's model.
      // 应用网关模型时同时固定端点与 Profile：对一台环境为空的 App，只有模型 id 是不够的；
      // 运行时解析的是第一个可承担 main 的 Profile，只写 legacy mainAgentModel 会让别的
      // Profile（例如指向 Magpie 的 Codex 配置）继续作为下一回合的模型。
      const current = await context.config.get();
      const existing = (current.modelProfiles ?? []).find((entry) => entry.id === "magpie" && entry.enabled !== false);
      const profile: ModelProfile = existing === undefined
        ? {
          id: "magpie",
          label: "Magpie",
          baseUrl: gateway.endpoint,
          model: reference,
          models: gateway.models.map((model) => model.id),
          uses: ["main", "worker"],
          enabled: true,
        }
        : { ...existing, model: reference };
      const profiles = [profile, ...(current.modelProfiles ?? []).filter((entry) => entry.id !== "magpie")];
      sendJson(response, 200, {
        config: publicConfig(await context.config.update({
          modelProfiles: profiles,
          ...profileLegacyFields(profile),
        })),
        gateway: await inspectMagpieGateway(),
      });
    } catch (error: unknown) {
      sendJson(response, 500, {
        error: error instanceof Error ? error.message : "Could not validate the gateway model catalog.",
      });
    }
    return;
  }

  if (request.method === "PUT" && url.pathname === "/api/settings/providers") {
    sendJson(response, 409, { error: "Worker CLI providers were removed; the native worker runs in-process." });
    return;
  }

  const providerMatch = url.pathname.match(/^\/api\/settings\/providers\/([^/]+)$/);
  if (request.method === "DELETE" && providerMatch?.[1] !== undefined) {
    sendJson(response, 409, { error: "Worker CLI providers were removed; there is nothing to delete." });
    return;
  }

  if (url.pathname === "/api/audit/selfcheck" || url.pathname.startsWith("/api/audit/selfcheck/")) {
    // The loop is a first-class audit object: list its rounds or run one now.
    // 回路本身是一等审计对象：列出各轮，或立即运行一轮。
    const { runSelfCheckRound, readSelfCheckRounds } = await import("./eval/self-check.ts");
    try {
      if (method === "GET" && url.pathname === "/api/audit/selfcheck") {
        sendJson(response, 200, { rounds: await readSelfCheckRounds(context.dataDirectory) });
        return;
      }
      if (method === "POST" && url.pathname === "/api/audit/selfcheck") {
        const body = await readJsonBody(request).catch(() => ({}) as Record<string, unknown>);
        const round = await runSelfCheckRound({
          dataDirectory: context.dataDirectory,
          journal: context.journal,
          fullTests: (body as Record<string, unknown>).fullTests === true,
        });
        sendJson(response, 200, { round });
        return;
      }
      const one = /^\/api\/audit\/selfcheck\/([^/]+)$/.exec(url.pathname);
      if (method === "GET" && one !== null) {
        const round = (await readSelfCheckRounds(context.dataDirectory, 50)).find((candidate) => candidate.id === decodeURIComponent(one[1]!));
        if (round === undefined) sendJson(response, 404, { error: "Unknown self-check round." });
        else sendJson(response, 200, { round });
        return;
      }
    } catch (error: unknown) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : "The self-check round failed." });
      return;
    }
  }

  if (url.pathname === "/api/audit/review" || url.pathname === "/api/audit/apply" || url.pathname === "/api/audit/revert") {
    // AI self-review: read the stored proposal, generate a new one, or apply one
    // configuration change. Applying is a single-field write the owner clicked.
    // AI 自我评审：读取已存的提案、生成新的，或应用其中一项配置改动。应用是所有者点击后的单字段写入。
    const { runSelfReview, loadReview } = await import("./audit/self-review.ts");
    const { applyReviewAction, revertReviewAction } = await import("./audit/apply-review.ts");
    try {
      if (url.pathname === "/api/audit/review" && method === "GET") {
        sendJson(response, 200, { review: (await loadReview(context.dataDirectory)) ?? null });
        return;
      }
      if (url.pathname === "/api/audit/review" && method === "POST") {
        sendJson(response, 200, { review: await runSelfReview(context.dataDirectory, context.journal) });
        return;
      }
      const body = await readJsonBody(request);
      const actionId = typeof body.actionId === "string" ? body.actionId : "";
      if (actionId.length === 0) {
        sendJson(response, 400, { error: "actionId is required." });
        return;
      }
      if (url.pathname === "/api/audit/apply" && method === "POST") {
        const applied = await applyReviewAction(context.dataDirectory, context.journal, actionId);
        sendJson(response, 200, { applied, review: await loadReview(context.dataDirectory) });
        return;
      }
      if (url.pathname === "/api/audit/revert" && method === "POST") {
        const reverted = await revertReviewAction(context.dataDirectory, context.journal, actionId);
        sendJson(response, 200, { reverted, review: await loadReview(context.dataDirectory) });
        return;
      }
    } catch (error: unknown) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : "The review request failed." });
      return;
    }
  }

  if (url.pathname.startsWith("/api/invocations")) {
    // The invocation ledger is shared across data directories, so an agent that
    // runs with an isolated CLONE_HOME is still visible in the owner's audit.
    // Deletion is a tombstone appended to the shared file, never a rewrite: the
    // file is appended to by several processes at once.
    // 调用账本跨数据目录共享，因此使用隔离 CLONE_HOME 的 Agent 仍会出现在所有者审计中。
    // 删除是追加到共享文件的墓碑，绝不重写文件：多个进程会同时追加它。
    try {
      if (method === "GET" && url.pathname === "/api/invocations") {
        const requested = Number.parseInt(url.searchParams.get("limit") ?? "100", 10);
        const limit = Number.isFinite(requested) ? Math.min(Math.max(requested, 1), 500) : 100;
        const result = await searchInvocations({
          dataDirectory: context.dataDirectory,
          limit,
          query: url.searchParams.get("q") ?? "",
          includeDeleted: url.searchParams.get("includeDeleted") === "1",
        });
        sendJson(response, 200, result);
        return;
      }
      const markMatch = /^\/api\/invocations\/(delete|restore)$/.exec(url.pathname);
      if (method === "POST" && markMatch !== null) {
        const body = await readJsonBody(request);
        const ids = Array.isArray(body.ids)
          ? body.ids
            .filter((id): id is string => typeof id === "string")
            .map((id) => id.trim())
            .filter((id) => id.length > 0)
          : [];
        if (ids.length === 0) {
          sendJson(response, 400, { error: "Choose at least one invocation." });
          return;
        }
        if (ids.length > 1000) {
          sendJson(response, 400, { error: "Too many invocations in one request." });
          return;
        }
        if (ids.some((id) => id.length > MAX_INVOCATION_ID_LENGTH)) {
          sendJson(response, 400, { error: "Invocation ids look invalid." });
          return;
        }
        const changed = await markInvocations({ dataDirectory: context.dataDirectory }, ids, markMatch[1] === "delete");
        sendJson(response, 200, { changed });
        return;
      }
      const match = /^\/api\/invocations\/([^/]+)$/.exec(url.pathname);
      if (method === "GET" && match !== null) {
        const record = await readInvocation(decodeURIComponent(match[1]!), { dataDirectory: context.dataDirectory });
        if (record === undefined) sendJson(response, 404, { error: "Unknown invocation." });
        else sendJson(response, 200, { record });
        return;
      }
    } catch (error: unknown) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : "Invalid invocation request." });
      return;
    }
  }

  if (url.pathname.startsWith("/api/audit")) {
    // The audit is a projection of the journal. Deleting a session hides it from the
    // conversation list only; the record stays here, marked deleted, so an eval never
    // loses a run because someone tidied their sidebar.
    // 审计是 Journal 的投影。删除会话只是把它从对话列表隐藏；记录仍留在这里并标为已删除，
    // 评估不会因为有人整理了侧边栏而丢掉某个 Run。
    const audit = await import("./audit/audit-service.ts");
    try {
      const deletedRunIds = await context.sessions.deletedRunIds();
      const gateway = url.searchParams.get("gateway") !== "0";
      if (method === "GET" && url.pathname === "/api/audit/turns") {
        const turnAudit = await import("./audit/turn-audit.ts");
        const requested = Number.parseInt(url.searchParams.get("limit") ?? "100", 10);
        const result = await turnAudit.searchTurnAudits(context.journal, {
          limit: Number.isFinite(requested) ? requested : 100,
          query: url.searchParams.get("q") ?? "",
        });
        sendJson(response, 200, result);
        return;
      }
      if (method === "GET" && url.pathname === "/api/audit/export") {
        const records = await audit.loadAudits(context.journal, { gateway, deletedRunIds });
        response.writeHead(200, {
          "content-type": "application/x-ndjson; charset=utf-8",
          "content-disposition": `attachment; filename="clone-ai-audit-${new Date().toISOString().slice(0, 10)}.jsonl"`,
          "cache-control": "no-store",
        });
        response.end(audit.toJsonl(records));
        return;
      }
      const labelMatch = /^\/api\/audit\/([^/]+)\/label$/.exec(url.pathname);
      if (method === "POST" && labelMatch !== null) {
        const body = await readJsonBody(request);
        const runId = decodeURIComponent(labelMatch[1]!);
        await audit.labelRun(context.journal, runId, body.verdict, body.note);
        const [record] = await audit.loadAudits(context.journal, { runId, gateway: false, deletedRunIds });
        sendJson(response, 200, { record });
        return;
      }
      if (method === "GET" && url.pathname === "/api/audit") {
        const records = await audit.loadAudits(context.journal, { gateway, deletedRunIds });
        sendJson(response, 200, {
          summary: audit.summarizeAudits(records),
          records: records.slice(-200).reverse(),
          activeProviders: context.activeProviders,
        });
        return;
      }
      const one = /^\/api\/audit\/([^/]+)$/.exec(url.pathname);
      if (method === "GET" && one !== null) {
        const [record] = await audit.loadAudits(context.journal, { runId: decodeURIComponent(one[1]!), gateway, deletedRunIds });
        if (record === undefined) sendJson(response, 404, { error: "Unknown run." });
        else sendJson(response, 200, { record });
        return;
      }
    } catch (error: unknown) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : "Invalid audit request." });
      return;
    }
  }

  if (request.method === "POST" && url.pathname === "/api/export") {
    // The owner takes their data out from the desktop. The chosen folder is a
    // parent; a timestamped subfolder keeps a second export from overwriting
    // the first, and the data directory may never be the destination.
    // 所有者从桌面把数据带走。所选文件夹只是父目录；带时间戳的子目录使第二次导出不会覆盖
    // 第一次，且数据目录本身绝不能作为导出目标。
    try {
      const body = await readJsonBody(request);
      const raw = typeof body.destination === "string" ? body.destination.trim() : "";
      if (raw.length === 0) {
        sendJson(response, 400, { error: "Choose a folder for the export." });
        return;
      }
      const expanded = expandHome(raw);
      if (!isAbsolute(expanded)) {
        sendJson(response, 400, { error: "The export destination must be an absolute path." });
        return;
      }
      const parent = resolve(expanded);
      const dataDirectory = resolve(context.dataDirectory);
      if (parent === dataDirectory || parent.startsWith(`${dataDirectory}${sep}`) || dataDirectory.startsWith(`${parent}${sep}`)) {
        sendJson(response, 400, { error: "The export destination must be outside the clone data directory." });
        return;
      }
      const stamp = new Date().toISOString().slice(0, 23).replace(/[-:]/g, "").replace("T", "-").replace(".", "-");
      const destination = join(parent, `clone-ai-export-${stamp}`);
      const manifest = await exportOwnerData({ dataDirectory, destination });
      sendJson(response, 200, { destination, manifest, summary: describeExport(manifest, destination), excludes: EXPORT_EXCLUDES });
    } catch (error: unknown) {
      sendJson(response, 500, { error: error instanceof Error ? error.message : "The export failed." });
    }
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/tables/export") {
    // A table the owner keeps: the desktop sends the CSV it already shows, and
    // the daemon writes it into the folder the owner picked. The write stays
    // owner-initiated — no agent scope, no approval, no Worker.
    // 所有者要留下的表格：桌面端把它已经显示的 CSV 发来，daemon 写进所有者挑中的文件夹。
    // 写入者是所有者而不是 Agent——不需要作用域、批准或 Worker。
    try {
      const body = await readJsonBody(request);
      const raw = typeof body.destination === "string" ? body.destination.trim() : "";
      const csv = typeof body.csv === "string" ? body.csv : "";
      if (raw.length === 0) {
        sendJson(response, 400, { error: "Choose a folder for the table." });
        return;
      }
      if (csv.trim().length === 0) {
        sendJson(response, 400, { error: "The table has no content to export." });
        return;
      }
      const bytes = Buffer.byteLength(csv, "utf8");
      if (bytes > MAX_TABLE_CSV_BYTES) {
        sendJson(response, 413, { error: `The table is too large to export (${bytes} bytes).` });
        return;
      }
      const expanded = expandHome(raw);
      if (!isAbsolute(expanded)) {
        sendJson(response, 400, { error: "The table destination must be an absolute path." });
        return;
      }
      const parent = resolve(expanded);
      const stats = await stat(parent).catch(() => undefined);
      if (stats === undefined || !stats.isDirectory()) {
        sendJson(response, 400, { error: "The table destination must be an existing folder." });
        return;
      }
      const dataDirectory = resolve(context.dataDirectory);
      if (parent === dataDirectory || parent.startsWith(`${dataDirectory}${sep}`) || dataDirectory.startsWith(`${parent}${sep}`)) {
        sendJson(response, 400, { error: "The table destination must be outside the clone data directory." });
        return;
      }
      const stamp = new Date().toISOString().slice(0, 23).replace(/[-:]/g, "").replace("T", "-").replace(".", "-");
      const name = `clone-ai-table-${stamp}.csv`;
      const target = join(parent, name);
      // "wx" refuses an existing file: a stale export is never overwritten.
      // "wx" 拒绝已存在的文件：旧导出永远不会被覆盖。
      await writeFile(target, csv, { encoding: "utf8", flag: "wx" });
      sendJson(response, 200, { path: target, name, bytes });
    } catch (error: unknown) {
      sendJson(response, 500, { error: error instanceof Error ? error.message : "The table export failed." });
    }
    return;
  }

  if (url.pathname.startsWith("/api/authority")) {
    // Only the owner's desktop app reaches this (bearer token above). Workers
    // and the Main Agent have no route or tool that edits authority.
    // 只有所有者的桌面 App 能到这里（上面的 bearer token）。Worker 与 Main Agent 没有任何
    // 修改权限的路由或工具。
    try {
      if (method === "GET" && url.pathname === "/api/authority") {
        const config = context.authority.snapshot();
        sendJson(response, 200, { config, summary: describeAuthority(config) });
        return;
      }
      if (method === "GET" && url.pathname === "/api/authority/decisions") {
        const events = (await context.runtimeView.get()).events
          .filter((event) => event.type === "policy.decided" || event.type === "authority.changed")
          .slice(-100)
          .reverse();
        sendJson(response, 200, { events });
        return;
      }
      if (method === "PUT" && url.pathname === "/api/authority/domains") {
        const body = await readJsonBody(request);
        sendJson(response, 200, { config: await context.authority.setDomainLevel(body.domain as never, body.level as never) });
        return;
      }
      if (method === "POST" && url.pathname === "/api/authority/policies") {
        const body = await readJsonBody(request);
        const policy = await context.authority.addPolicy({
          label: body.label as string,
          scopes: body.scopes,
          maxAutonomy: body.maxAutonomy as never,
          ...(typeof body.validFrom === "string" ? { validFrom: body.validFrom } : {}),
          ...(typeof body.validUntil === "string" ? { validUntil: body.validUntil } : {}),
        });
        sendJson(response, 201, { policy });
        return;
      }
      const revoke = /^\/api\/authority\/policies\/([^/]+)$/.exec(url.pathname);
      if (method === "DELETE" && revoke !== null) {
        sendJson(response, 200, { policy: await context.authority.revokePolicy(decodeURIComponent(revoke[1]!)) });
        return;
      }
    } catch (error: unknown) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : "Invalid authority request." });
      return;
    }
  }

  if (request.method === "GET" && url.pathname === "/api/connectors") {
    // Declarations only. A connector's target is a path the owner chose; the
    // env list holds variable names, so nothing here can carry a credential.
    // 只返回声明。target 是所有者选定的路径；env 只有变量名，因此这里不可能携带凭据。
    sendJson(response, 200, {
      connectors: await readConnectorSettings(context.dataDirectory),
      actions: await readActionConnectorSettings(context.dataDirectory),
    });
    return;
  }

  if (request.method === "PUT" && url.pathname === "/api/connectors") {
    const body = await readJsonBody(request);
    const entries = Array.isArray(body.connectors) ? body.connectors : undefined;
    const actions = Array.isArray(body.actions) ? body.actions : undefined;
    if (body.connectors !== undefined && entries === undefined) {
      sendJson(response, 400, { error: "connectors must be an array." });
      return;
    }
    if (body.actions !== undefined && actions === undefined) {
      sendJson(response, 400, { error: "actions must be an array." });
      return;
    }
    if (entries === undefined && actions === undefined) {
      sendJson(response, 400, { error: "Provide a connectors or actions array." });
      return;
    }
    try {
      if (entries !== undefined) await writeConnectorSettings(context.dataDirectory, entries);
      if (actions !== undefined) await writeActionConnectorSettings(context.dataDirectory, actions);
      sendJson(response, 200, {
        connectors: await readConnectorSettings(context.dataDirectory),
        actions: await readActionConnectorSettings(context.dataDirectory),
      });
    } catch (error: unknown) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : "Invalid connector declaration." });
    }
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/connectors/email") {
    sendJson(response, 200, await readEmailConnectorStatus(context.dataDirectory));
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/connectors/email") {
    const body = await readJsonBody(request);
    try {
      sendJson(response, 200, await saveEmailConnector(context.dataDirectory, {
        ...(typeof body.provider === "string" ? { provider: body.provider } : {}),
        email: typeof body.email === "string" ? body.email : "",
        ...(typeof body.password === "string" ? { password: body.password } : {}),
        ...(typeof body.host === "string" ? { host: body.host } : {}),
        ...(typeof body.port === "number" ? { port: body.port } : {}),
        ...(typeof body.secure === "boolean" ? { secure: body.secure } : {}),
        ...(typeof body.startTls === "boolean" ? { startTls: body.startTls } : {}),
      }));
    } catch (error: unknown) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : "Invalid email connector configuration." });
    }
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/tools") {
    // Declarations only. The projection drops env, command, args and url, so a
    // credential in mcp.json cannot reach the settings page.
    // 只返回声明。投影会丢弃 env、command、args 与 url，因此 mcp.json 里的凭据到不了设置页。
    try {
      sendJson(response, 200, await readToolCatalog(context.dataDirectory, context.workspacePath));
    } catch (error: unknown) {
      sendJson(response, 500, { error: error instanceof Error ? error.message : "Could not read the MCP catalog." });
    }
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/tools/registry") {
    // The curated marketplace. Entries carry fixed, reviewed package specs and
    // no credentials; the search runs here so the UI and the server share one
    // matching rule.
    // 精选市场。条目携带固定、核对过的包规格与凭据；搜索在服务器执行，UI 与服务器共用同一条
    // 匹配规则。
    const query = url.searchParams.get("q") ?? "";
    sendJson(response, 200, { entries: searchMcpRegistry(query), total: MCP_REGISTRY.length });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/skills/registry") {
    // The built-in skill market. Entries are authored with this repository and
    // carry their own bodies; the search runs here so the UI and the server
    // share one matching rule. `installed` comes from the same roots the Main
    // Agent scans.
    // 内置技能市场。条目与本仓库一起撰写并自带正文；搜索在服务器执行，UI 与服务器共用一条
    // 匹配规则。`installed` 来自 Main Agent 扫描的同一组根目录。
    const query = url.searchParams.get("q") ?? "";
    try {
      const catalog = await readToolCatalog(context.dataDirectory, context.workspacePath);
      const installed = new Set(catalog.skills.map((skill) => skill.name));
      sendJson(response, 200, {
        entries: searchSkillRegistry(query).map((entry) => ({ ...entry, installed: installed.has(entry.name) })),
        total: SKILL_REGISTRY.length,
      });
    } catch (error: unknown) {
      sendJson(response, 500, { error: error instanceof Error ? error.message : "Could not read the skill market." });
    }
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/skills/install") {
    // Installing writes one SKILL.md under the clone home. The owner confirms
    // in the settings page; a route that forgets the flag fails closed.
    // 安装会把一个 SKILL.md 写入 clone home。所有者在设置页确认；忘记该标志的路由 fail closed。
    const body = await readJsonBody(request);
    if (body.acknowledgeInstall !== true) {
      sendJson(response, 400, { error: "Installing a skill writes into the clone home; the owner must confirm the install." });
      return;
    }
    try {
      await installRegistrySkill(context.dataDirectory, typeof body.name === "string" ? body.name : "");
      sendJson(response, 200, await readToolCatalog(context.dataDirectory, context.workspacePath));
    } catch (error: unknown) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : "Could not install the skill." });
    }
    return;
  }

  const skillMatch = url.pathname.match(/^\/api\/skills\/([^/]+)$/);
  if (request.method === "GET" && skillMatch !== null) {
    try {
      const skill = await readInstalledSkill(
        context.dataDirectory,
        context.workspacePath,
        decodeURIComponent(skillMatch[1]!),
      );
      if (skill === undefined) {
        sendJson(response, 404, { error: `No skill named "${decodeURIComponent(skillMatch[1]!)}".` });
        return;
      }
      sendJson(response, 200, { skill });
    } catch (error: unknown) {
      sendJson(response, 500, { error: error instanceof Error ? error.message : "Could not read the skill." });
    }
    return;
  }

  if (request.method === "DELETE" && skillMatch !== null) {
    try {
      await removeInstalledSkill(context.dataDirectory, decodeURIComponent(skillMatch[1]!));
      sendJson(response, 200, await readToolCatalog(context.dataDirectory, context.workspacePath));
    } catch (error: unknown) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : "Could not remove the skill." });
    }
    return;
  }

  const mcpToggleMatch = url.pathname.match(/^\/api\/tools\/mcp\/([^/]+)\/enabled$/);
  if (request.method === "POST" && mcpToggleMatch !== null) {
    const body = await readJsonBody(request);
    if (typeof body.enabled !== "boolean") {
      sendJson(response, 400, { error: "enabled must be a boolean." });
      return;
    }
    try {
      sendJson(response, 200, await setMcpServerEnabled(
        context.dataDirectory,
        context.workspacePath,
        decodeURIComponent(mcpToggleMatch[1]!),
        body.enabled,
      ));
    } catch (error: unknown) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : "Could not update the MCP server." });
    }
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/tools/probe") {
    // Probe only: spawn the package, return its tools, write nothing. The
    // settings page shows the result so the owner can assign a risk per tool
    // before anything is installed.
    // 只探测：启动包、返回工具、不写任何东西。设置页展示结果，让所有者在安装前为每个工具指定风险。
    const body = await readJsonBody(request);
    try {
      sendJson(response, 200, {
        tools: await probeNpmPackage({
          package: typeof body.package === "string" ? body.package : "",
          args: body.args,
          workspacePath: context.workspacePath,
        }),
      });
    } catch (error: unknown) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : "Could not probe the MCP package." });
    }
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/tools/probe-registry") {
    // A marketplace probe. The client sends an entry id and input values; the
    // package, argv and fixed environment come from the reviewed registry.
    // 市场探测。客户端发送条目 id 与输入值；包、argv 与固定环境来自核对过的清单。
    const body = await readJsonBody(request);
    try {
      const resolved = resolveRegistryServer({
        entryId: typeof body.entryId === "string" ? body.entryId : "",
        inputs: body.inputs,
        dataDirectory: context.dataDirectory,
      });
      sendJson(response, 200, {
        tools: await probeNpmPackage({
          package: resolved.package,
          args: resolved.args,
          env: resolved.env,
          workspacePath: context.workspacePath,
        }),
      });
    } catch (error: unknown) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : "Could not probe the marketplace entry." });
    }
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/tools/install-registry") {
    // Same owner-confirmed install as the free-text path, except the package
    // spec, argv and environment are resolved from the registry rather than
    // accepted from the client.
    // 与自由文本路径相同的所有者确认安装，只是包规格、argv 与环境由清单解析，而不是从客户端
    // 接受。
    const body = await readJsonBody(request);
    try {
      const resolved = resolveRegistryServer({
        entryId: typeof body.entryId === "string" ? body.entryId : "",
        inputs: body.inputs,
        dataDirectory: context.dataDirectory,
      });
      sendJson(response, 200, await installMcpServer({
        dataDirectory: context.dataDirectory,
        workspacePath: context.workspacePath,
        id: resolved.id,
        package: resolved.package,
        args: resolved.args,
        env: resolved.env,
        tools: body.tools,
        acknowledgeInstall: body.acknowledgeInstall === true,
      }));
    } catch (error: unknown) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : "Could not install the marketplace entry." });
    }
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/tools/install") {
    // Installation is owner-confirmed: `acknowledgeInstall` comes from the
    // settings dialog, and the install re-probes so a package that changed its
    // tools cannot be installed behind the tool list the owner approved.
    // 安装由所有者确认：`acknowledgeInstall` 来自设置对话框，且安装会重新探测，使改变工具表的包
    // 无法绕过所有者批准的工具清单。
    const body = await readJsonBody(request);
    try {
      sendJson(response, 200, await installMcpServer({
        dataDirectory: context.dataDirectory,
        workspacePath: context.workspacePath,
        id: typeof body.id === "string" ? body.id : "",
        package: typeof body.package === "string" ? body.package : "",
        args: body.args,
        tools: body.tools,
        acknowledgeInstall: body.acknowledgeInstall === true,
      }));
    } catch (error: unknown) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : "Could not install the MCP server." });
    }
    return;
  }

  const mcpServerMatch = url.pathname.match(/^\/api\/tools\/mcp\/([^/]+)$/);
  if (request.method === "DELETE" && mcpServerMatch !== null) {
    try {
      sendJson(response, 200, await removeMcpServer(
        context.dataDirectory,
        context.workspacePath,
        decodeURIComponent(mcpServerMatch[1]!),
      ));
    } catch (error: unknown) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : "Could not remove the MCP server." });
    }
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/conversation") {
    // The continuous thread behind the Chat tab. Runs are tasks and are listed
    // separately; a conversational turn must not become its own session.
    // 对话页背后的连续线程。Run 是任务、单独列出；一次普通对话不该变成自己的会话。
    const { readConversation } = await import("./main-agent/conversation-history.ts");
    const limit = Number(url.searchParams.get("limit") ?? 200);
    sendJson(response, 200, { messages: await readConversation(context.dataDirectory, Number.isFinite(limit) ? limit : 200) });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/situation") {
    // Read the shared journal rather than opening a new store, and do not let
    // a GUI poll trigger connector writes: observation is the background
    // loop's job, so refreshing a panel cannot append duplicate observations.
    // 读共享的 Journal，而不是新开一个 Store；且不让 GUI 轮询触发 Connector 写入：
    // 观察是后台循环的职责，因此刷新面板不会重复追加观察事件。
    const briefing = await compileBriefing({
      journal: context.journal,
      events: (await context.runtimeView.get()).events,
      dataDirectory: context.dataDirectory,
      workspacePath: context.workspacePath,
      includeObservations: false,
    });
    sendJson(response, 200, {
      text: briefing.text,
      overdue: briefing.situation.overdueCommitments,
      dueSoon: briefing.situation.dueSoonCommitments,
      activeGoals: briefing.situation.activeGoals,
      selfModel: briefing.situation.selfModel,
      folders: briefing.folders,
      observations: briefing.observations.map((result) => ({
        connectorId: result.connectorId,
        count: result.observations.length,
        error: result.error,
      })),
    });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/settings") {
    sendJson(response, 200, await context.agentSettings.get());
    return;
  }
  if (request.method === "GET" && url.pathname === "/api/agents") {
    sendJson(response, 200, { providers: [{ id: "native", title: "Native worker", command: "in-process", installed: true, installable: false }] });
    return;
  }
  if (request.method === "POST" && url.pathname === "/api/agents/install-missing") {
    // Nothing to install: the only worker runs in-process.
    // 没有需要安装的东西：唯一的 Worker 在进程内运行。
    sendJson(response, 200, { installed: [], providers: [{ id: "native", title: "Native worker", command: "in-process", installed: true, installable: false }] });
    return;
  }
  if (request.method === "GET" && url.pathname === "/api/memory/governed/recall") {
    // The owner's way of asking "what will the twin actually remember from
    // this?" — recall against the one governed library, not a panel-only copy.
    // The answer is exactly what a worker assignment would receive.
    // 所有者问"分身到底会从这句话里想起什么"的方式——对唯一的受治理库做召回，
    // 而不是某个只在面板里存在的副本。答案就是 Worker 派发会收到的东西。
    const query = url.searchParams.get("q")?.trim() ?? "";
    if (query.length === 0) {
      sendJson(response, 400, { error: "A recall test needs a query." });
      return;
    }
    const source = new GovernedMemorySource(context.dataDirectory, 4, context.journal);
    const matches = await source.recall(query, "recall-test");
    sendJson(response, 200, {
      query,
      matches: matches.map((match) => ({
        summary: match.memory.summary,
        score: match.score,
        matchedTerms: match.matchedTerms,
      })),
    });
    return;
  }
  if (request.method === "GET" && url.pathname === "/api/reporting/bad-cases") {
    const text = await context.badCaseLog.readLog();
    sendJson(response, 200, { text });
    return;
  }
  if (request.method === "GET" && url.pathname === "/api/attention") {
    // One list of what needs the owner, composed from the services that own
    // each item. Read-only: acting on an item goes through its service.
    // 一份"需要所有者处理"的列表，由拥有每一项的服务合成。只读：对某项采取行动要走它所属的服务。
    const state = await new PersonalStateStore(context.journal).refresh();
    const sweep = await sweepConnectors({ dataDirectory: context.dataDirectory, workspacePath: context.workspacePath, limitPerConnector: 5 });
    sendJson(response, 200, {
      items: buildAttention({
        commitments: Object.values(state.commitments),
        goals: Object.values(state.goals),
        observations: sweep.observations.map((observation, index) => ({ ...observation, connectorId: sweep.results[index]?.connectorId })),
        candidates: await context.memoryGovernance.pendingCandidates(),
        suggestions: await context.improvement.pending(),
        opportunities: await context.opportunityService.list(),
      }),
    });
    return;
  }
  if (request.method === "GET" && url.pathname === "/api/opportunities") {
    const opportunities = await context.opportunityService.list();
    sendJson(response, 200, { opportunities });
    return;
  }
  const opportunityMatch = url.pathname.match(/^\/api\/opportunities\/([^/]+)\/(accept|dismiss)$/);
  if (request.method === "POST" && opportunityMatch?.[1] !== undefined && opportunityMatch?.[2] !== undefined) {
    const cardId = decodeURIComponent(opportunityMatch[1]);
    const accepted = opportunityMatch[2] === "accept";
    try {
      const card = await context.opportunityService.find(cardId);
      // Accepting must produce work, not just a resolved card. The trigger
      // alone leaves the run in `planning`, which no consumer ever picks up —
      // so the deterministic planner attaches a plan here and the run reaches
      // `queued`, where the same consumer that serves the chat takes it.
      // Otherwise "accept" is a button that creates a run which forever sits
      // unstarted, which is worse than no run at all: it looks like a promise.
      // 接受必须产生工作，而不只是一张被处置的卡片。仅 acceptTrigger 会把 Run 留在
      // `planning`，而没有任何消费者会捡起它——因此这里用确定性规划器附上计划，让 Run
      // 进入 `queued`，交给与聊天同一个消费者。否则“接受”就是一个创建出永远不启动的
      // Run 的按钮，比没有 Run 更糟：它看起来像一句承诺。
      let runId: string | undefined;
      if (accepted && card !== undefined) {
        // A failed-task card is a diagnosis entry point, not a request to
        // repeat the same failing run. Re-running it verbatim produced a wall
        // of duplicate failures and hid the actual reason.
        // 失败任务卡片是诊断入口，不是重复执行同一条失败任务的按钮。
        // 原样重跑只会堆出一墙重复失败，并把真正原因藏起来。
        if (card.source === "failed_task") {
          const failedRunId = card.serves?.kind === "run" ? card.serves.id : undefined;
          if (failedRunId === undefined) {
            sendJson(response, 409, { error: "The failed run this card refers to is no longer available." });
            return;
          }
          await context.opportunityService.resolve(cardId, "accepted");
          sendJson(response, 200, { decided: cardId, runId: failedRunId, inspectOnly: true });
          return;
        }
        const { run } = await context.runtime.acceptTrigger({
          kind: "signal",
          summary: card.title,
          payload: { opportunityId: card.id, source: card.source, whyNow: card.whyNow, trigger: "opportunity.accepted" },
        });
        const settings = await context.agentSettings.get();
        const enabled = new Set(settings.agents.filter((agent) => agent.enabled).map((agent) => agent.id));
        const plan = buildFallbackPlan(`${card.title}。${card.proposedResult}`, enabled);
        await context.runtime.attachPlan(run.id, {
          ...plan,
          // The card knew which commitment it served; the plan inheriting that
          // link is what lets the reconcile loop settle the commitment when
          // this run lands. Without it the run completes and the Friday it was
          // for stays open forever.
          // 卡片知道自己服务的是哪个承诺；计划继承这条联动，收敛环才能在这个 Run 落地时
          // 结算该承诺。没有它，Run 完成了，而它为之而做的那个周五永远悬而未结。
          ...(card.serves?.kind === "commitment" ? { servesCommitmentId: card.serves.id } : {}),
        });
        runId = run.id;
      }
      await context.opportunityService.resolve(cardId, accepted ? "accepted" : "dismissed");
      sendJson(response, 200, { decided: cardId, ...(runId === undefined ? {} : { runId }) });
    } catch (error: unknown) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : "The opportunity could not be resolved." });
    }
    return;
  }
  if (request.method === "GET" && url.pathname === "/api/improvement") {
    sendJson(response, 200, { enabled: ImprovementService.enabled(), suggestions: await context.improvement.pending(), ...await context.improvement.usage() });
    return;
  }
  const improvementDecision = url.pathname.match(/^\/api\/improvement\/suggestions\/([^/]+)\/(approve|dismiss)$/);
  if (request.method === "POST" && improvementDecision?.[1] !== undefined && improvementDecision?.[2] !== undefined) {
    const id = decodeURIComponent(improvementDecision[1]);
    try {
      if (improvementDecision[2] === "approve") sendJson(response, 200, await context.improvement.approve(id));
      else {
        await context.improvement.dismiss(id);
        sendJson(response, 200, { dismissed: id });
      }
    } catch (error: unknown) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : "The decision could not be recorded." });
    }
    return;
  }
  if (request.method === "GET" && url.pathname === "/api/memory/candidates") {
    const candidates = await context.memoryGovernance.pendingCandidates();
    sendJson(response, 200, {
      candidates: candidates.map((candidate) => ({
        ...candidate,
        piiFindings: scanMemoryPii(candidate.summary),
      })),
    });
    return;
  }
  if (request.method === "GET" && url.pathname === "/api/memory/governed") {
    // The .md files are the content layer the owner owns, and a hand edit made
    // in a text editor is as legitimate as one made here — so fold those edits
    // in before reading, or the GUI would show a stale view and quietly
    // overwrite work done outside it.
    // .md 文件是所有者拥有的内容层，在文本编辑器里做的手改与在这里做的一样正当——
    // 所以先把这些改动折回再读，否则 GUI 会显示过期视图，并悄悄覆盖在它之外完成的工作。
    let syncError: string | undefined;
    try {
      await context.memoryGovernance.syncFromFiles();
    } catch (error: unknown) {
      syncError = error instanceof Error ? error.message : "The memory files could not be read.";
    }
    if (syncError !== undefined) {
      const snapshot = await context.memoryGovernance.inspectPending();
      sendJson(response, 200, { ...snapshot, syncError });
      return;
    }
    const [memories, stats] = await Promise.all([
      context.memoryGovernance.list(),
      context.memoryGovernance.stats(),
    ]);
    sendJson(response, 200, { memories, stats, ...(syncError === undefined ? {} : { syncError }) });
    return;
  }
  if (request.method === "POST" && url.pathname === "/api/memory/governed/sync") {
    try {
      sendJson(response, 200, { synced: await context.memoryGovernance.syncFromFiles() });
    } catch (error: unknown) {
      sendJson(response, 500, { error: error instanceof Error ? error.message : "The memory files could not be synced." });
    }
    return;
  }
  if (request.method === "POST" && url.pathname === "/api/memory/governed") {
    const body = await readJsonBody(request);
    if (typeof body.summary !== "string" || body.summary.trim().length < 3) {
      sendJson(response, 400, { error: "A memory needs a summary of at least three characters." });
      return;
    }
    try {
      const memory = await context.memoryGovernance.author({
        summary: body.summary,
        ...(typeof body.content === "string" ? { content: body.content } : {}),
        ...(isMemoryType(body.type) ? { type: body.type } : {}),
        ...(isSensitivity(body.sensitivity) ? { sensitivity: body.sensitivity } : {}),
        ...(isConfidence(body.confidence) ? { confidence: body.confidence } : {}),
      });
      sendJson(response, 201, { memory });
    } catch (error: unknown) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : "The memory could not be created." });
    }
    return;
  }
  const memoryDetailMatch = url.pathname.match(/^\/api\/memory\/governed\/([^/]+)$/);
  if (request.method === "GET" && memoryDetailMatch?.[1] !== undefined) {
    // Progressive disclosure: the list carries summaries, and the body plus
    // provenance is fetched only when the owner opens one memory. A read counts
    // as use, exactly like a recall.
    // 渐进式披露：列表只带摘要，正文与来源只在所有者展开某一条时才读取。读取与召回一样计为使用。
    try {
      const memory = await context.memoryGovernance.read(decodeURIComponent(memoryDetailMatch[1]));
      if (memory === undefined) {
        sendJson(response, 404, { error: "This memory does not exist." });
        return;
      }
      const events = (await context.runtimeView.get()).events;
      const wanted = new Set(memory.sourceEvidenceIds);
      const evidence = wanted.size === 0 ? [] : events
        .filter((event) => event.type === "evidence.recorded" && wanted.has((event.payload as { id?: string }).id ?? ""))
        .map((event) => {
          const payload = event.payload as { id: string; kind: string; summary: string; locator?: string };
          return { id: payload.id, kind: payload.kind, summary: payload.summary, ...(payload.locator === undefined ? {} : { locator: payload.locator }) };
        });
      // Which work actually pulled this memory in, newest first: the journal is the
      // only place that records a recall against a run, so it is the honest answer
      // to "where was this used?" — the access count alone cannot say.
      // 这条记忆实际被哪次工作取用，最新在前：只有 Journal 把召回记录到具体 Run 上，
      // 因此"它用在哪了"只能从 Journal 得到——单看使用次数说不出这句话。
      const usage = events
        .filter((event) => event.type === "memory.recalled")
        .flatMap((event) => {
          const payload = event.payload as { query?: unknown; memories?: Array<{ id?: string }> };
          const mentioned = Array.isArray(payload.memories) && payload.memories.some((item) => item.id === memory.id);
          return mentioned
            ? [{
                at: event.occurredAt,
                ...(event.runId === undefined ? {} : { runId: event.runId }),
                query: typeof payload.query === "string" ? payload.query.slice(0, 160) : "",
              }]
            : [];
        })
        .reverse()
        .slice(0, 20);
      sendJson(response, 200, {
        memory,
        file: { path: context.memoryGovernance.filePathFor(memory) },
        evidence,
        usage,
        versions: await context.memoryGovernance.versions(memory.id),
      });
    } catch (error: unknown) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : "The memory could not be read." });
    }
    return;
  }

  const memoryConflictMatch = url.pathname.match(/^\/api\/memory\/governed\/conflicts\/([^/]+)\/keep-file$/);
  if (request.method === "POST" && memoryConflictMatch?.[1] !== undefined) {
    const body = await readJsonBody(request);
    if (body.confirmDiscardPendingChange !== true) {
      sendJson(response, 400, { error: "Confirm that the pending change will be discarded and the file kept." });
      return;
    }
    try {
      await context.memoryGovernance.keepConflictingFile(decodeURIComponent(memoryConflictMatch[1]));
      await context.memoryGovernance.syncFromFiles();
      sendJson(response, 200, { resolved: true });
    } catch (error: unknown) {
      sendJson(response, 409, { error: error instanceof Error ? error.message : "The memory conflict could not be resolved." });
    }
    return;
  }
  const governedMatch = url.pathname.match(/^\/api\/memory\/governed\/([^/]+)$/);
  if (request.method === "DELETE" && governedMatch?.[1] !== undefined) {
    // Deletion is the one irreversible memory action. The governance layer
    // refuses an active memory, so the owner must archive first; this route
    // maps that refusal to 409 rather than a generic 400.
    // 删除是唯一不可逆的记忆动作。治理层拒绝删除使用中的记忆，所有者必须先归档；本路由把
    // 这个拒绝映射成 409，而不是笼统的 400。
    const id = decodeURIComponent(governedMatch[1]);
    try {
      const removed = await context.memoryGovernance.remove(id);
      sendJson(response, 200, { deleted: { id: removed.id, summary: removed.summary } });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : "The memory could not be deleted.";
      const status = /does not exist/.test(message) ? 404 : /Archive this memory before deleting/.test(message) ? 409 : 400;
      sendJson(response, status, { error: message });
    }
    return;
  }
  if (request.method === "PATCH" && governedMatch?.[1] !== undefined) {
    const id = decodeURIComponent(governedMatch[1]);
    const body = await readJsonBody(request);
    if (body.undo === true) {
      // An undo is its own decision, not a field edit: it restores the whole
      // previous version, so a body that also carries fields would be two
      // contradictory instructions in one request.
      // 撤销是独立的决定，不是字段编辑：它恢复整个上一版本，因此同时携带字段的请求体就是一条
      // 请求里两条互相矛盾的指令。
      if (Object.keys(body).some((key) => key !== "undo")) {
        sendJson(response, 400, { error: "An undo restores the previous version whole; send only { undo: true }." });
        return;
      }
      try {
        const { memory, restored } = await context.memoryGovernance.undo(id);
        sendJson(response, 200, { memory, undo: { restoredVersion: restored.id, recordedAt: restored.recordedAt } });
      } catch (error: unknown) {
        sendJson(response, 400, { error: error instanceof Error ? error.message : "The memory could not be restored." });
      }
      return;
    }
    const update: Parameters<MemoryGovernance["update"]>[1] = {};
    if (typeof body.summary === "string") update.summary = body.summary;
    if (typeof body.content === "string") update.content = body.content;
    if (isMemoryType(body.type)) update.type = body.type;
    if (isSensitivity(body.sensitivity)) update.sensitivity = body.sensitivity;
    if (isConfidence(body.confidence)) update.confidence = body.confidence;
    const status = body.status === "active" || body.status === "archived" ? body.status : undefined;
    if (Object.keys(update).length === 0 && status === undefined) {
      sendJson(response, 400, { error: "A memory update needs at least one field." });
      return;
    }
    try {
      // Content first, then status: an archive is recorded with its own reason,
      // so folding it into the edit would lose why the memory went out of use.
      // 先内容后状态：归档会带着自己的原因入账，把它并进编辑就会丢掉"为什么不再使用"。
      let memory = Object.keys(update).length === 0
        ? undefined
        : await context.memoryGovernance.update(id, update);
      if (status !== undefined) {
        memory = status === "archived"
          ? await context.memoryGovernance.archive(id)
          : await context.memoryGovernance.restore(id);
      }
      sendJson(response, 200, { memory });
    } catch (error: unknown) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : "The memory could not be updated." });
    }
    return;
  }
  if (request.method === "GET" && url.pathname === "/api/context") {
    sendJson(response, 200, await buildContextView(context.dataDirectory));
    return;
  }
  if (request.method === "GET" && url.pathname === "/api/context/search") {
    const query = url.searchParams.get("q")?.trim() ?? "";
    if (query.length === 0) {
      sendJson(response, 400, { error: "A history search needs a query." });
      return;
    }
    sendJson(response, 200, { query, excerpts: await searchHistory(context.dataDirectory, query, { limit: 12 }) });
    return;
  }
  const candidateDecisionMatch = url.pathname.match(/^\/api\/memory\/candidates\/([^/]+)\/(promote|reject)$/);
  if (request.method === "POST" && candidateDecisionMatch?.[1] !== undefined && candidateDecisionMatch?.[2] !== undefined) {
    const candidateId = decodeURIComponent(candidateDecisionMatch[1]);
    const action = candidateDecisionMatch[2];
    const body = await readJsonBody(request);
    try {
      if (action === "promote") {
        if ((body.type !== undefined && !isMemoryType(body.type)) || (body.sensitivity !== undefined && !isSensitivity(body.sensitivity))) {
          sendJson(response, 400, { error: "Invalid memory type or sensitivity." });
          return;
        }
        const candidate = (await context.memoryGovernance.pendingCandidates()).find((item) => item.id === candidateId);
        if (candidate === undefined) {
          sendJson(response, 404, { error: "The requested memory candidate does not exist or was already decided." });
          return;
        }
        const memory = await context.memoryGovernance.promote(candidate, {
          ...(isMemoryType(body.type) ? { type: body.type } : {}),
          ...(isSensitivity(body.sensitivity) ? { sensitivity: body.sensitivity } : {}),
        });
        sendJson(response, 201, { memory });
      } else {
        await context.memoryGovernance.reject(candidateId, typeof body.reason === "string" ? body.reason : undefined);
        sendJson(response, 200, { decided: candidateId, action: "rejected" });
      }
    } catch (error: unknown) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : "The memory decision could not be recorded." });
    }
    return;
  }
  if (request.method === "GET" && url.pathname === "/api/schedules") {
    const occurrences = (await context.schedules.listOccurrences()).filter((item) => item.status === "unknown");
    let reportDeliveries: Awaited<ReturnType<DailyReportRunner["unknownDeliveries"]>> = [];
    let reportError = false;
    if (context.reportRunner !== undefined) {
      try {
        reportDeliveries = await context.reportRunner.unknownDeliveries();
      } catch (error: unknown) {
        reportError = true;
        logJson("error", "Daily report delivery state could not be read", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    sendJson(response, 200, { schedules: (await context.schedules.list()).map(toScheduleView), occurrences, reportDeliveries, reportError });
    return;
  }
  const reportDeliveryMatch = url.pathname.match(/^\/api\/reporting\/deliveries\/(\d{4}-\d{2}-\d{2})\/resolve$/);
  if (request.method === "POST" && reportDeliveryMatch?.[1] !== undefined) {
    if (context.reportRunner === undefined) {
      sendJson(response, 404, { error: "Reporting is not configured." });
      return;
    }
    const body = await readJsonBody(request);
    if ((body.resolution !== "retry" && body.resolution !== "dismiss") || body.confirmChecked !== true) {
      sendJson(response, 400, { error: "Confirm that you checked the email outcome before deciding." });
      return;
    }
    try {
      await context.reportRunner.resolveDelivery(reportDeliveryMatch[1], body.resolution);
      const result = body.resolution === "retry" ? await context.reportRunner.maybeSend() : "dismissed";
      sendJson(response, 200, { resolved: true, result });
    } catch (error: unknown) {
      sendJson(response, 409, { error: error instanceof Error ? error.message : "The report delivery could not be resolved." });
    }
    return;
  }
  if (request.method === "POST" && url.pathname === "/api/schedules") {
    const body = await readJsonBody(request);
    const query = typeof body.query === "string" ? body.query : "";
    const kind = isScheduleKind(body.kind) ? body.kind : "daily";
    const time = typeof body.time === "string" ? body.time : undefined;
    const weekdays = Array.isArray(body.weekdays) && body.weekdays.every((day) => typeof day === "number") ? body.weekdays : undefined;
    const dayOfMonth = typeof body.dayOfMonth === "number" ? body.dayOfMonth : undefined;
    const month = typeof body.month === "number" ? body.month : undefined;
    const cron = typeof body.cron === "string" ? body.cron : undefined;
    const intervalMinutes = typeof body.intervalMinutes === "number" ? body.intervalMinutes : undefined;
    try {
      sendJson(response, 201, { schedule: toScheduleView(await context.schedules.add({ query, kind, time, weekdays, dayOfMonth, month, cron, intervalMinutes })) });
    } catch (error: unknown) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : "The schedule is invalid." });
    }
    return;
  }

  const occurrenceMatch = url.pathname.match(/^\/api\/schedules\/occurrences\/([^/]+)\/resolve$/);
  if (request.method === "POST" && occurrenceMatch?.[1] !== undefined) {
    const body = await readJsonBody(request);
    if (body.resolution !== "retry" && body.resolution !== "dismiss") {
      sendJson(response, 400, { error: "Choose retry or dismiss after checking the outcome." });
      return;
    }
    try {
      await context.schedules.resolveOccurrence(decodeURIComponent(occurrenceMatch[1]), body.resolution);
      sendJson(response, 200, { resolved: true, resolution: body.resolution });
    } catch (error: unknown) {
      sendJson(response, 409, { error: error instanceof Error ? error.message : "The occurrence could not be resolved." });
    }
    return;
  }

  const scheduleMatch = url.pathname.match(/^\/api\/schedules\/([^/]+)$/);
  if (request.method === "PATCH" && scheduleMatch?.[1] !== undefined) {
    const body = await readJsonBody(request);
    if (typeof body.enabled !== "boolean") {
      sendJson(response, 400, { error: "A schedule update needs an enabled boolean." });
      return;
    }
    try {
      sendJson(response, 200, { schedule: toScheduleView(await context.schedules.setEnabled(decodeURIComponent(scheduleMatch[1]), body.enabled)) });
    } catch (error: unknown) {
      sendJson(response, 404, { error: error instanceof Error ? error.message : "The schedule was not found." });
    }
    return;
  }
  if (request.method === "GET" && url.pathname === "/api/computer-use/active") {
    const turns = listActiveDesktopTurns(context.dataDirectory);
    const items = turns.map((turn) => ({
      kind: "turn" as const,
      conversationId: turn.conversationId,
      turnId: turn.turnId,
      title: `Main Agent · ${turn.conversationId === "main-agent-conversation" ? "桌面操控" : turn.conversationId}`,
      currentTool: turn.currentTool,
      currentToolAt: turn.startedAt,
    }));
    sendJson(response, 200, { items });
    return;
  }
  if (request.method === "POST" && url.pathname === "/api/main-agent/stop") {
    const body = await readJsonBody(request);
    const parsed = parseConversationId(body.conversationId);
    if (!parsed.ok) { sendJson(response, 400, { error: parsed.error }); return; }
    const stopped = abortActiveTurn(context.dataDirectory, parsed.id);
    sendJson(response, 200, { conversationId: parsed.id, stopped });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/main-agent/route") {
    const body = await readJsonBody(request);
    const text = normalizeMainAgentRequestText(body.text);
    const turnId = typeof body.turnId === "string" && body.turnId.trim().length > 0
      ? body.turnId.trim()
      : randomUUID();
    let routeContext: RouteContext | undefined;
    if (body.context !== undefined) {
      const record = asRecord(body.context);
      const kind = record.kind;
      const id = typeof record.id === "string" ? record.id.trim() : "";
      if ((kind !== "task" && kind !== "conversation") || id.length === 0 || id.length > 200) {
        sendJson(response, 400, { error: "context must be {kind: \"task\" or \"conversation\", id}." });
        return;
      }
      routeContext = { kind, id };
    }
    // Routing is a decision, not a turn: it takes no Main Agent lock, runs no
    // tool, and journals its reason before the turn starts.
    // 路由是一个决定，不是一个回合：不取 Main Agent 锁、不运行工具，并在回合开始前写入理由。
    const route = await routeConversation({
      dataDirectory: context.dataDirectory,
      text,
      turnId,
      ...(routeContext === undefined ? {} : { context: routeContext }),
    });
    sendJson(response, 200, route);
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/main-agent/turn-choice") {
    const parsed = parseConversationId(url.searchParams.get("conversationId") ?? undefined);
    if (!parsed.ok) {
      sendJson(response, 400, { error: parsed.error });
      return;
    }
    const choice = await readTurnChoice(context.dataDirectory, parsed.id);
    sendJson(response, 200, { choice: choice ?? null });
    return;
  }

  if (request.method === "PUT" && url.pathname === "/api/main-agent/turn-choice") {
    const body = await readJsonBody(request);
    const parsed = parseConversationId(body.conversationId);
    if (!parsed.ok) {
      sendJson(response, 400, { error: parsed.error });
      return;
    }
    if (body.model !== undefined && typeof body.model !== "string") {
      sendJson(response, 400, { error: "model must be a string (empty clears it)." });
      return;
    }
    if (body.effort !== undefined && typeof body.effort !== "string") {
      sendJson(response, 400, { error: "effort must be a string (empty clears it)." });
      return;
    }
    const model = typeof body.model === "string" ? body.model.trim() : undefined;
    if (model !== undefined && model.length > 200) {
      sendJson(response, 400, { error: "model must be at most 200 characters." });
      return;
    }
    let effort = typeof body.effort === "string" ? body.effort.trim() : undefined;
    if (effort !== undefined && effort.length > 0) {
      effort = normalizeEffort(effort);
      if (effort === undefined) {
        sendJson(response, 400, { error: "effort must be a name of a known level." });
        return;
      }
    }
    const choice = await writeTurnChoice(context.dataDirectory, parsed.id, {
      ...(model === undefined ? {} : { model }),
      ...(effort === undefined ? {} : { effort }),
    });
    sendJson(response, 200, { choice: choice ?? null });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/main-agent/queue") {
    const body = await readJsonBody(request);
    const conversation = parseConversationId(body.conversationId);
    if (!conversation.ok) {
      sendJson(response, 400, { error: conversation.error });
      return;
    }
    const text = normalizeMainAgentRequestText(body.text);
    if (text.length === 0) {
      sendJson(response, 400, { error: "A queued follow-up needs non-empty text." });
      return;
    }
    if (await context.sessions.isConversationDeleted(conversation.id)) {
      sendJson(response, 409, { error: "This conversation was hidden. Restore it before sending." });
      return;
    }
    const queued = enqueueActiveTurnInput(context.dataDirectory, conversation.id, text);
    if (!queued.ok) {
      sendJson(response, queued.reason === "queue-full" ? 429 : 409, {
        error: queued.reason === "queue-full"
          ? "The running turn's follow-up queue is full."
          : "No turn is running for this conversation.",
      });
      return;
    }
    sendJson(response, 200, {
      queued: true,
      id: queued.input.id,
      at: queued.input.at,
      conversationId: conversation.id,
    });
    return;
  }

  if (request.method === "POST" && (url.pathname === "/api/main-agent/stream" || url.pathname === "/api/main-agent/query")) {
    const streaming = url.pathname === "/api/main-agent/stream";
    const body = await readJsonBody(request);
    const overrides = parseTurnModelAndEffort(body);
    if (!overrides.ok) {
      sendJson(response, 400, { error: overrides.error });
      return;
    }
    const conversation = parseConversationId(body.conversationId);
    if (!conversation.ok) {
      sendJson(response, 400, { error: conversation.error });
      return;
    }
    // A turn that actually runs with an explicit pick becomes the
    // conversation's saved choice, even if the picker's own save call never
    // reached the server. Absent fields keep the stored value.
    // 真正带着显式选择运行的回合会成为该对话保存的选择，即使选择器自己的保存请求没有到达
    // 服务端。缺省字段保留已存值。
    if (overrides.model !== undefined || overrides.effort !== undefined) {
      void writeTurnChoice(context.dataDirectory, conversation.id, {
        ...(overrides.model === undefined ? {} : { model: overrides.model }),
        ...(overrides.effort === undefined ? {} : { effort: overrides.effort }),
      }).catch(() => undefined);
    }
    const attachments = parseAttachments(body.attachments);
    if (!attachments.ok) {
      sendJson(response, 400, { error: attachments.error });
      return;
    }
    const text = normalizeMainAgentRequestText(body.text);
    const turnId = typeof body.turnId === "string" && body.turnId.trim().length > 0
      ? body.turnId.trim()
      : randomUUID();
    const callerKind = typeof request.headers["x-clone-caller"] === "string" ? request.headers["x-clone-caller"] : undefined;
    const callerSession = typeof request.headers["x-clone-caller-session"] === "string" ? request.headers["x-clone-caller-session"] : undefined;
    // A request that names no caller is the owner talking through the desktop
    // app, not an anonymous client. Recording "unknown" made every owner turn
    // in the audit unreadable.
    // 未声明调用方的请求就是所有者通过桌面 App 在说话，而不是匿名客户端。记录成 "unknown" 会让
    // 审计里每一次所有者回合都读不出是谁。
    const invocation = {
      surface: callerKind === "whatsapp" ? "mobile" as const : "desktop" as const,
      caller: {
        kind: callerKind ?? "desktop",
        ...(callerSession === undefined ? {} : { sessionId: callerSession }),
      },
      // The running workspace, not the daemon's cwd. The prompt, the briefing
      // and the invocation ledger all belong to the workspace the owner chose.
      // 运行中的工作区，而不是守护进程的 cwd。Prompt、简报与调用台账都属于所有者选择的工作区。
      workspacePath: context.workspacePath,
    };
    if (text.length === 0 && attachments.images.length === 0 && attachments.documents.length === 0 && attachments.binaryDocuments.length === 0) {
      sendJson(response, 400, { error: "Please enter a request before sending." });
      return;
    }
    // A hidden conversation does not accept new turns until it is restored:
    // the owner removed it from the sidebar, and a send from a stale tab must
    // not revive it silently.
    // 隐藏的对话在恢复前不接受新回合：所有者已把它从侧栏移除，陈旧标签页的发送不得悄悄复活它。
    if (await context.sessions.isConversationDeleted(conversation.id)) {
      sendJson(response, 409, { error: "This conversation was hidden. Restore it before sending." });
      return;
    }
    const reservation = turnKey(context.dataDirectory, turnId);
    if (inFlightTurns.has(reservation)) {
      sendJson(response, 409, {
        error: "This turn is already running.",
        ...(streaming ? {} : { deduplicated: true }),
      });
      return;
    }
    // A remote channel can retry after its own timeout. Reusing a terminal
    // turn id returns the original result instead of running the request again.
    // 远程通道可能在自身超时后重试；终态回合复用原 id 时返回原结果，而不是再次执行。
    if (!streaming) {
      const existingTurn = (await readMainAgentTurnRecords(context.dataDirectory))
        .find((record) => record.id === turnId && conversationIdOf(record.conversationId) === conversation.id);
      if (existingTurn?.status === "completed") {
        sendJson(response, 200, { reply: existingTurn.reply ?? "", newRuns: [], deduplicated: true });
        return;
      }
      if (existingTurn?.status === "failed" || existingTurn?.status === "interrupted") {
        sendJson(response, 409, {
          error: existingTurn.error ?? "This turn already ended without a successful reply.",
          deduplicated: true,
        });
        return;
      }
      if (existingTurn?.status === "started") {
        sendJson(response, 409, { error: "This turn is already running.", deduplicated: true });
        return;
      }
    }
    // A follow-up for a running turn is queued into it instead of being
    // refused. Attachments need the next turn's attachment resolver, so they
    // keep the existing busy response rather than being silently dropped.
    // 运行中回合的跟进会排入该回合，而不是被拒绝。附件需要下一回合的附件解析器，因此仍
    // 保留既有忙碌响应，而不是静默丢弃。
    if (text.length > 0
      && attachments.images.length === 0
      && attachments.documents.length === 0
      && attachments.binaryDocuments.length === 0) {
      const queued = enqueueActiveTurnInput(context.dataDirectory, conversation.id, text);
      if (queued.ok) {
        const payload = {
          queued: true,
          id: queued.input.id,
          at: queued.input.at,
          conversationId: conversation.id,
        };
        if (streaming) {
          response.writeHead(200, {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache",
            connection: "keep-alive",
            "x-accel-buffering": "no",
          });
          response.write(`event: queued-input\ndata: ${JSON.stringify(payload)}\n\n`);
          response.write(`event: done\ndata: ${JSON.stringify(payload)}\n\n`);
          response.end();
        } else {
          sendJson(response, 200, payload);
        }
        return;
      }
      if (queued.reason === "queue-full") {
        sendJson(response, 429, { error: "The running turn's follow-up queue is full." });
        return;
      }
    }
    const resolvedAttachments = await resolveAttachmentDocuments(attachments);
    if (!resolvedAttachments.ok) {
      sendJson(response, 400, { error: resolvedAttachments.error });
      return;
    }
    const { documents, reports } = resolvedAttachments;
    // Delay the SSE headers until the Main Agent lock is held. A busy
    // conversation must remain a readable 409, not an already-open stream. A
    // turn waiting for a capacity slot is not a collision: it waits for another
    // task to finish and may still start.
    // 等到拿到 Main Agent 锁再发 SSE 头。对话正忙时必须仍是可读的 409，而不是已经打开的流。
    // 等待容量槽位的回合不是碰撞：它在等另一个任务结束，仍可能开始。
    let streamOpen = false;
    // A client that goes away must not leave the model running. The abort is
    // passed to the turn, which cancels the stream and every in-flight tool.
    // 客户端断开后不能让模型继续跑。这个 abort 会传给回合，取消流与所有在途工具。
    const abortController = new AbortController();
    const abortOnClose = (): void => {
      if (!response.writableEnded) abortController.abort(new Error("The client disconnected."));
    };
    response.on("close", abortOnClose);
    const ensureStream = (): void => {
      if (streamOpen) return;
      streamOpen = true;
      response.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      });
    };
    const send = (event: string, data: unknown): void => {
      if (response.writableEnded || response.destroyed) return;
      ensureStream();
      response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    // Waiting for a capacity slot is visible: the client gets a queued event
    // (which also opens the SSE stream) and keeps resetting its stall timer.
    // 等待容量槽位是可见的：客户端收到 queued 事件（它也打开 SSE 流），并持续重置停滞计时器。
    let lastQueuedAt = 0;
    inFlightTurns.add(reservation);
    const releaseIdleSleep = context.idleSleepGuard.acquire();
    // While a streaming turn waits on a dispatched Worker or a long model call
    // the SSE connection is silent. Keepalive comments prove the stream is
    // alive without inventing tool or progress events; they begin only after
    // the stream is open, so a busy request stays a readable JSON 409.
    // 流式回合等待派发的 Worker 或长模型调用时 SSE 连接没有数据。保活注释证明流仍活着，
    // 又不伪造工具或进度事件；它们只在流已打开后发送，因此忙碌请求仍是可读的 JSON 409。
    let keepaliveTimer: NodeJS.Timeout | undefined;
    if (streaming && context.streamKeepaliveMs > 0) {
      keepaliveTimer = setInterval(() => {
        if (!streamOpen || response.writableEnded || response.destroyed) return;
        response.write(": keepalive\n\n");
      }, context.streamKeepaliveMs);
      keepaliveTimer.unref?.();
    }
    try {
      const result = await runRecordedMainAgentTurn(context.dataDirectory, text, turnId, {
        conversationId: conversation.id,
        ...(attachments.images.length === 0 ? {} : { images: attachments.images }),
        ...(documents.length === 0 ? {} : { documents }),
        ...(overrides.model === undefined ? {} : { model: overrides.model }),
        ...(overrides.effort === undefined ? {} : { effort: overrides.effort }),
        ...invocation,
        questions: context.ownerQuestions,
        signal: abortController.signal,
        ...(streaming ? {
          onDelta: (delta) => send("delta", { delta }),
          onQueued: (info) => {
            const now = Date.now();
            if (now - lastQueuedAt < 2_000) return;
            lastQueuedAt = now;
            send("queued", info);
          },
          onToolEvent: (event) => send("tool", event),
        } : {}),
      });
      const payload = { ...result, ...(reports.length === 0 ? {} : { attachmentReports: reports }) };
      void refreshConversationTitle(context.dataDirectory, conversation.id).catch(() => undefined);
      if (streaming) send("done", payload);
      else sendJson(response, 200, payload);
    } catch (error: unknown) {
      if (!streamOpen) {
        const busy = error instanceof MainAgentBusyError;
        const capacity = error instanceof MainAgentCapacityError;
        if (!streaming && !busy && !capacity) throw error;
        sendJson(response, busy ? 409 : capacity ? 503 : 500, {
          error: error instanceof Error ? error.message : "The Main Agent failed.",
        });
        return;
      }
      const errorMessage = error instanceof Error ? error.message : String(error);
      if (abortController.signal.aborted || /turn was cancelled|cancelled by the caller|aborted by/i.test(errorMessage)) {
        // Owner-initiated Stop is not a failure: close the stream as a stopped turn
        // so the client renders "stopped" rather than an execution error.
        // 所有者主动停止不是失败：按已停止回合正常结束流，界面显示“已停止”而不是执行报错。
        if (streaming) send("done", { reply: "", stopped: true, newRuns: [] });
        else sendJson(response, 200, { reply: "", stopped: true, newRuns: [] });
        return;
      }
      const message = error instanceof Error ? error.message : "The Main Agent failed.";
      const display = describeFailureForOwner(message);
      send("failed", {
        error: message,
        errorSummary: display.summary,
        errorGuidance: display.guidance,
        errorCancelled: display.cancelled,
      });
    } finally {
      if (keepaliveTimer !== undefined) clearInterval(keepaliveTimer);
      releaseIdleSleep();
      inFlightTurns.delete(reservation);
      response.off("close", abortOnClose);
      if (streamOpen) response.end();
    }
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/main-agent/prompt-snapshots") {
    // Recent prompt provenance, newest first. The full material lives in the
    // content-addressed file named by `locator`; this listing carries hashes,
    // model, and effort so a change can be spotted without opening it.
    // 最近的提示词溯源，新的在前。完整材料在 `locator` 指向的内容寻址文件里；此列表
    // 只带哈希、模型与强度，不打开文件就能看出变化。
    const requested = Number.parseInt(url.searchParams.get("limit") ?? "20", 10);
    const take = Number.isFinite(requested) ? Math.min(Math.max(requested, 1), 100) : 20;
    const events = (await context.runtimeView.get()).events;
    const snapshots = events
      .filter((event) => event.type === "main_agent.prompt_snapshot")
      .slice(-take)
      .reverse()
      .map((event) => ({ sequence: event.sequence, occurredAt: event.occurredAt, ...asRecord(event.payload) }));
    sendJson(response, 200, { snapshots });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/requests") {    const body = await readJsonBody(request);
    const query = typeof body.query === "string" ? body.query.trim() : "";
    if (query.length === 0) {
      sendJson(response, 400, { error: "Please enter work before sending." });
      return;
    }
    const result = await runQuery(
      context.dataDirectory,
      query,
      {},
      await context.agentSettings.get(),
      { workspacePath: context.workspacePath, ownerDecisionNotifier: context.ownerDecisionNotifier },
    );
    sendJson(response, 201, result);
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/main-agent/interruptions") {
    const body = await readJsonBody(request);
    const turnId = typeof body.turnId === "string" ? body.turnId.trim() : "";
    const text = normalizeMainAgentRequestText(body.text);
    const error = typeof body.error === "string" ? body.error.trim() : "";
    const startedAt = typeof body.startedAt === "string" ? body.startedAt : undefined;
    const conversation = parseConversationId(body.conversationId);
    if (!conversation.ok) {
      sendJson(response, 400, { error: conversation.error });
      return;
    }
    if (turnId.length === 0 || text.length === 0 || error.length === 0) {
      sendJson(response, 400, { error: "An interruption record needs turnId, text, and error." });
      return;
    }
    const record = await recordMainAgentTurnInterrupted(context.dataDirectory, {
      turnId,
      text,
      error,
      conversationId: conversation.id,
      ...(startedAt === undefined ? {} : { startedAt }),
    });
    // Only a turn that started can be interrupted; a rejected or queued
    // request must not invent a conversation row.
    // 只有开始过的回合才能被中断；被拒绝或仍在排队的请求不得凭空造出对话行。
    sendJson(response, 202, record === undefined
      ? { recorded: false, reason: "This turn never started, so there is nothing to interrupt." }
      : { recorded: true, turn: record });
    return;
  }

  const forkMatch = url.pathname.match(/^\/api\/conversations\/([^/]+)\/fork$/);
  if (request.method === "POST" && forkMatch?.[1] !== undefined) {
    const conversation = parseConversationId(decodeURIComponent(forkMatch[1]));
    if (!conversation.ok) {
      sendJson(response, 400, { error: conversation.error });
      return;
    }
    const body = await readJsonBody(request);
    const turnId = typeof body.turnId === "string" ? body.turnId.trim() : "";
    if (turnId.length === 0) {
      sendJson(response, 400, { error: "A fork needs the completed turnId to fork at." });
      return;
    }
    const requestedId = typeof body.newConversationId === "string" ? body.newConversationId.trim() : "";
    const newConversationId = requestedId.length === 0 ? `conversation-${randomUUID()}` : requestedId;
    const outcome = await forkConversation(context.dataDirectory, {
      conversationId: conversation.id,
      turnId,
      newConversationId,
    });
    if (!outcome.ok) {
      const status = /not part of conversation|has no turns/.test(outcome.error)
        ? 404
        : /cannot be forked/.test(outcome.error)
          ? 409
          : 400;
      sendJson(response, status, { error: outcome.error });
      return;
    }
    sendJson(response, 201, outcome.result);
    return;
  }

  const sessionMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)$/);
  if (request.method === "GET" && sessionMatch?.[1] !== undefined) {
    const runId = decodeURIComponent(sessionMatch[1]);
    if (await isKnownConversation(context.dataDirectory, runId)) {
      if (await context.sessions.isConversationDeleted(runId)) {
        sendJson(response, 404, { error: "This conversation was hidden together with its tasks." });
        return;
      }
      sendJson(response, 200, await buildMainAgentConversation(context.dataDirectory, runId, {
        runIds: await context.sessions.deletedRunIds(),
        conversationIds: new Set((await context.sessions.deletedConversations()).map((entry) => entry.id)),
          workspacePath: context.workspacePath,
      }, () => context.runtimeView.get()));
      return;
    }
    if (await context.sessions.isDeleted(runId)) {
      sendJson(response, 404, { error: "This session was removed from the local conversation list." });
      return;
    }
    const { events } = await context.runtimeView.get();
    const parentConversationId = mainAgentRunConversations(events).get(runId);
    if (parentConversationId !== undefined && await context.sessions.isConversationDeleted(parentConversationId)) {
      sendJson(response, 404, { error: "This conversation was hidden together with its tasks." });
      return;
    }
    sendJson(response, 200, await buildSession(context.dataDirectory, runId, await context.agentSettings.get(), () => context.runtimeView.get(), context.workspacePath));
    return;
  }
  if (request.method === "PATCH" && sessionMatch?.[1] !== undefined) {
    const runId = decodeURIComponent(sessionMatch[1]);
    if (!(await isKnownConversation(context.dataDirectory, runId))) {
      sendJson(response, 400, { error: "Only conversations can be renamed or pinned." });
      return;
    }
    if (await context.sessions.isConversationDeleted(runId)) {
      sendJson(response, 404, { error: "This conversation was hidden together with its tasks." });
      return;
    }
    const body = await readJsonBody(request);
    const hasTitle = Object.prototype.hasOwnProperty.call(body, "title");
    const hasPinned = Object.prototype.hasOwnProperty.call(body, "pinned");
    if (!hasTitle && !hasPinned) {
      sendJson(response, 400, { error: "Provide a title or pinned setting." });
      return;
    }
    if (hasPinned && typeof body.pinned !== "boolean") {
      sendJson(response, 400, { error: "pinned must be a boolean." });
      return;
    }
    if (hasTitle) {
      if (typeof body.title !== "string" || cleanManualConversationTitle(body.title) === undefined) {
        sendJson(response, 400, { error: "The title must be non-empty and at most 80 characters." });
        return;
      }
      await renameConversationTitle(context.dataDirectory, runId, body.title);
    }
    if (hasPinned) await context.sessions.setConversationPinned(runId, body.pinned as boolean);
    const stored = hasTitle ? (await readConversationTitles(context.dataDirectory))[runId]?.title : undefined;
    sendJson(response, 200, {
      id: runId,
      ...(stored === undefined ? {} : { title: stored }),
      ...(hasPinned ? { pinned: body.pinned as boolean } : {}),
    });
    return;
  }
  if (request.method === "DELETE" && sessionMatch?.[1] !== undefined) {
    const runId = decodeURIComponent(sessionMatch[1]);
    if (await isKnownConversation(context.dataDirectory, runId)) {
      // Hiding a conversation hides the tasks it spawned, in one step. 隐藏对话时一并隐藏它派生出的任务。
      const view = await context.runtimeView.get();
      const children = [...mainAgentRunConversations(view.events)]
        .filter(([id, conversationId]) => conversationId === runId && view.runs.some((run) => run.id === id))
        .map(([id]) => id);
      await context.sessions.deleteConversation(runId, children);
      sendJson(response, 204, undefined);
      return;
    }
    const { runs } = await context.runtimeView.get();
    if (!runs.some((run) => run.id === runId)) {
      sendJson(response, 404, { error: "The requested local session does not exist." });
      return;
    }
    await context.sessions.delete(runId);
    sendJson(response, 204, undefined);
    return;
  }

  const restoreMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/restore$/);
  if (request.method === "POST" && restoreMatch?.[1] !== undefined) {
    const target = decodeURIComponent(restoreMatch[1]);
    if (await isKnownConversation(context.dataDirectory, target)) {
      await context.sessions.restoreConversation(target);
    } else {
      const { events } = await context.runtimeView.get();
      const parentConversationId = mainAgentRunConversations(events).get(target);
      if (parentConversationId !== undefined && await context.sessions.isConversationDeleted(parentConversationId)) {
        // Restoring a child task of a hidden conversation restores its parent
        // first; the selected child itself is also restored if it had been
        // hidden separately before the parent.
        // 恢复隐藏对话的子任务时先恢复父对话；若该子任务此前也被单独隐藏，一并恢复它。
        await context.sessions.restoreConversation(parentConversationId);
        await context.sessions.restore(target);
      } else {
        await context.sessions.restore(target);
      }
    }
    sendJson(response, 204, undefined);
    return;
  }

  const agentSettingMatch = url.pathname.match(/^\/api\/settings\/agents\/([^/]+)$/);
  if (request.method === "PATCH" && agentSettingMatch?.[1] !== undefined) {
    const body = await readJsonBody(request);
    const update: { enabled?: boolean; providerId?: string; modelProfileId?: string; effort?: string | null } = {};
    if (typeof body.enabled === "boolean") update.enabled = body.enabled;
    if (typeof body.providerId === "string" && body.providerId.trim().length > 0) update.providerId = body.providerId;
    if (typeof body.modelProfileId === "string") update.modelProfileId = body.modelProfileId;
    if (typeof body.effort === "string" || body.effort === null) update.effort = body.effort;
    if (Object.keys(update).length === 0) {
      sendJson(response, 400, { error: "An agent setting update needs enabled, providerId, modelProfileId, or effort." });
      return;
    }
    try {
      sendJson(response, 200, await context.agentSettings.updateAgent(decodeURIComponent(agentSettingMatch[1]), update));
    } catch (error: unknown) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : "The agent setting could not be updated." });
    }
    return;
  }

  const agentInstallMatch = url.pathname.match(/^\/api\/agents\/([^/]+)\/install$/);
  if (request.method === "POST" && agentInstallMatch?.[1] !== undefined) {
    sendJson(response, 409, { error: "No worker CLI can be installed; the native worker runs in-process." });
    return;
  }

  if (request.method === "PATCH" && url.pathname === "/api/memory/settings") {
    // Retired with the legacy memory store: recall is governed by the library
    // itself, and a second settings surface would describe a system that no
    // longer exists. Kept as an explicit 410 so a stale client learns why
    // instead of reading a 404 as "wrong path".
    // 随 legacy 记忆存储一同退役：召回由记忆库本身治理，第二个设置界面描述的是一套
    // 已不存在的系统。保留显式 410，使旧客户端能知道原因，而不是把 404 当成"路径错了"。
    sendJson(response, 410, { error: "The legacy memory store was retired; use the governed memory library." });
    return;
  }

  const progressMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/progress$/);
  if (request.method === "GET" && progressMatch?.[1] !== undefined) {
    const runId = decodeURIComponent(progressMatch[1]);
    try {
      sendJson(response, 200, context.runtime.getRunProgress(runId));
    } catch (error: unknown) {
      sendJson(response, 404, { error: error instanceof Error ? error.message : "Unknown run." });
    }
    return;
  }

  const traceMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/trace$/);
  if (request.method === "GET" && traceMatch?.[1] !== undefined) {
    // The full, ordered trace of one run: every journal event in plain language,
    // with the raw payload kept one level down. This is the view an owner or an
    // eval reads to answer "what actually happened, in what order?".
    // 单个 Run 的完整有序轨迹：每条 Journal 事件都用可读的语言呈现，原始数据放在下一层。
    // 所有者或评估据此回答"究竟发生了什么、按什么顺序"。
    const runId = decodeURIComponent(traceMatch[1]);
    try {
      // The trace reads raw events rather than the shared projection: a partial
      // or synthetic event that cannot be reduced still has a readable line.
      // 轨迹读取原始事件而不是共享投影：无法归约的残缺或合成事件仍然有可读的一行。
      const events = await context.journal.list();
      const run = events.find((event) => event.type === "run.created" && event.runId === runId);
      if (run === undefined) {
        sendJson(response, 404, { error: "Unknown run." });
        return;
      }
      const taskId = run.taskId;
      const task = events.find((event) => event.type === "task.created" && event.taskId === taskId);
      const triggerId = task === undefined ? undefined : String(asRecord(task.payload).triggerId ?? "");
      const items = events
        .filter((event) => event.runId === runId
          || (event.runId === undefined && taskId !== undefined && event.taskId === taskId)
          || (event.type === "trigger.received" && triggerId !== undefined && String(asRecord(event.payload).id ?? "") === triggerId))
        .sort((left, right) => left.sequence - right.sequence)
        .map((event) => {
          const described = toTimelineItem(event);
          return {
            sequence: event.sequence,
            at: described.occurredAt,
            type: event.type,
            label: described.label,
            detail: described.detail,
            payload: JSON.stringify(event.payload ?? null).slice(0, 2_000),
          };
        });
      sendJson(response, 200, { runId, taskId: taskId ?? null, items });
    } catch (error: unknown) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : "The trace could not be read." });
    }
    return;
  }


  if (request.method === "GET" && url.pathname === "/api/approvals/pending") {
    // What the phone bridge needs to ask about: runs paused on a decision, with
    // enough context to be answerable from a notification.
    // 手机桥需要询问的对象：停在决定上的 Run，附带足以在通知里作答的上下文。
    const view = await context.runtimeView.get();
    const pending = view.runs
      .filter((run) => run.status === "waiting_approval" && run.activeStepId !== undefined)
      .map((run) => ({
        runId: run.id,
        stepId: run.activeStepId!,
        title: view.tasks[run.taskId]?.title ?? "未命名任务",
        ...(run.planId === undefined ? {} : { planId: run.planId }),
        updatedAt: run.updatedAt,
      }));
    sendJson(response, 200, { approvals: pending });
    return;
  }

  const answerQuestionMatch = url.pathname.match(/^\/api\/questions\/([^/]+)\/answer$/);
  if (request.method === "POST" && answerQuestionMatch?.[1] !== undefined) {
    // The Main Agent is blocked inside ask_owner; this click is what resolves
    // that tool call and lets the same turn continue.
    // Main Agent 正阻塞在 ask_owner 里；这次点击解析该工具调用，让同一回合继续。
    const body = await readJsonBody(request);
    try {
      const answered = context.ownerQuestions.answer(decodeURIComponent(answerQuestionMatch[1]!), {
        ...(typeof body.choiceId === "string" ? { choiceId: body.choiceId } : {}),
        ...(typeof body.text === "string" ? { text: body.text } : {}),
      });
      if (answered === undefined) {
        sendJson(response, 404, { error: "No such pending question." });
        return;
      }
      sendJson(response, 200, { answered: true, questionId: answered.id });
    } catch (error: unknown) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : "The answer could not be recorded." });
    }
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/approvals/requested") {
    const body = await readJsonBody(request);
    const runId = typeof body.runId === "string" ? body.runId : "";
    const stepId = typeof body.stepId === "string" ? body.stepId : "";
    if (runId.length === 0 || stepId.length === 0) {
      sendJson(response, 400, { error: "runId and stepId are required." });
      return;
    }
    try {
      // Read the journal rather than the daemon's in-memory projection: the run
      // may have been created by another process a moment ago.
      // 读 Journal 而不是守护进程的内存投影：这个 Run 可能刚刚由另一个进程创建。
      const view = await context.runtimeView.get();
      const run = view.runs.find((candidate) => candidate.id === runId);
      if (run === undefined) {
        sendJson(response, 404, { error: "Unknown run." });
        return;
      }
      if (run.status !== "waiting_approval") {
        sendJson(response, 409, { error: "The run is not waiting for approval." });
        return;
      }
      await context.journal.append({
        type: "approval.requested",
        taskId: run.taskId,
        runId,
        payload: {
          stepId,
          channel: "whatsapp",
          ...(typeof body.codeId === "string" ? { codeId: body.codeId } : {}),
          ...(typeof body.expiresAt === "string" ? { expiresAt: body.expiresAt } : {}),
          requestedAt: new Date().toISOString(),
        },
      });
      sendJson(response, 200, { recorded: true });
    } catch (error: unknown) {
      sendJson(response, 404, { error: error instanceof Error ? error.message : "Unknown run." });
    }
    return;
  }

  const approvalMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/approve$/);
  if (request.method === "POST" && approvalMatch?.[1] !== undefined) {
    try {
      // An approval issued for one step must not approve another.
      // 针对某一步签发的审批不得批准另一步。
      const body = await readJsonBody(request);
      const expectedStepId = typeof body.stepId === "string" && body.stepId.trim().length > 0 ? body.stepId.trim() : undefined;
      const result = await approveQueryRun(
        context.dataDirectory,
        decodeURIComponent(approvalMatch[1]),
        await context.agentSettings.get(),
        { workspacePath: context.workspacePath },
        expectedStepId,
      );
      sendJson(response, 200, result);
    } catch (error: unknown) {
      sendJson(response, runActionStatus(error), { error: error instanceof Error ? error.message : "The run could not be approved." });
    }
    return;
  }
  const rejectMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/reject$/);
  if (request.method === "POST" && rejectMatch?.[1] !== undefined) {
    try {
      const result = await rejectQueryRun(
        context.dataDirectory,
        decodeURIComponent(rejectMatch[1]),
        await context.agentSettings.get(),
        { workspacePath: context.workspacePath },
      );
      sendJson(response, 200, result);
    } catch (error: unknown) {
      sendJson(response, runActionStatus(error), { error: error instanceof Error ? error.message : "The run could not be rejected." });
    }
    return;
  }
  const reviewMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/review$/);
  if (request.method === "POST" && reviewMatch?.[1] !== undefined) {
    const body = await readJsonBody(request);
    if (body.decision !== "accept" && body.decision !== "reject") {
      sendJson(response, 400, { error: "Review requires an explicit accept or reject decision." });
      return;
    }
    try {
      const result = await reviewQueryRun(context.dataDirectory, decodeURIComponent(reviewMatch[1]), body.decision, { workspacePath: context.workspacePath });
      sendJson(response, 200, result);
    } catch (error: unknown) {
      sendJson(response, runActionStatus(error), { error: error instanceof Error ? error.message : "The review could not be recorded." });
    }
    return;
  }
  const cancelMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/cancel$/);
  if (request.method === "POST" && cancelMatch?.[1] !== undefined) {
    try {
      const runId = decodeURIComponent(cancelMatch[1]);
      const result = await cancelQueryRun(
        context.dataDirectory,
        runId,
        await context.agentSettings.get(),
        { workspacePath: context.workspacePath },
      );
      // Cancelling a Run from the desktop HUD also stops its parent Main Agent
      // turn so the Main Agent does not immediately issue the next screen click.
      // 从桌面 HUD 取消 Run 时一并中止其父主 Agent 回合，避免主循环紧接着发出下一次屏幕点击。
      try {
        const { events } = await loadRuntimeView(context.dataDirectory);
        const conversationId = mainAgentRunConversations(events).get(runId);
        if (typeof conversationId === "string" && conversationId.length > 0) abortActiveTurn(context.dataDirectory, conversationId);
      } catch {
        // Best-effort turn abort must never mask a successful Run cancellation.
        // 尽力中止回合失败不得掩盖已成功的 Run 取消。
      }
      sendJson(response, 200, result);
    } catch (error: unknown) {
      sendJson(response, runActionStatus(error), { error: error instanceof Error ? error.message : "The run could not be cancelled." });
    }
    return;
  }
  sendJson(response, 404, { error: "The local companion endpoint was not found." });
}

async function buildDashboard(
  dataDirectory: string,
  sessions: SessionStore,
  questions: readonly PendingOwnerQuestion[] = [],
  loadView: () => Promise<RuntimeView> = () => loadRuntimeView(dataDirectory),
): Promise<DashboardView> {
  const { events, state, tasks, runs } = await loadView();
  const turns = await readMainAgentTurnRecords(dataDirectory);
  const storedTitles = await readConversationTitles(dataDirectory);
  const deletedRunIds = await sessions.deletedRunIds();
  // A run belongs to the conversation its trigger named. When that conversation
  // is hidden, runs spawned after the delete must hide with it too, not only the
  // snapshot taken at delete time.
  // Run 属于其 Trigger 点名的对话。该对话被隐藏时，删除之后才派发的 Run 也必须一起隐藏，
  // 而不只是删除时刻快照里的那些。
  const derived = mainAgentRunConversations(events);
  const deletedConversationIds = new Set((await sessions.deletedConversations()).map((entry) => entry.id));
  const visibleRuns = runs.filter((run) => !deletedRunIds.has(run.id)
    && !deletedConversationIds.has(derived.get(run.id) ?? ""));
  const visibleRunIds = new Set(visibleRuns.map((run) => run.id));
  const eventsByRun = new Map<string, JournalEvent[]>();
  for (const event of events) {
    if (event.runId === undefined) continue;
    const list = eventsByRun.get(event.runId) ?? [];
    list.push(event);
    eventsByRun.set(event.runId, list);
  }
  // A conversational turn is not a task. Those runs stay in the journal and
  // the audit; the sidebar shows conversations and dispatched tasks.
  // 对话不是任务。这些 Run 留在 Journal 与审计里；侧栏展示对话与派发任务。
  const taskRuns = visibleRuns.filter((run) => !isConversationalRun(state, run));
  // Every conversation is a row; the Runs its turns dispatched are its children.
  // 每个对话都是一行，回合派发的 Run 作为它的子行。
  const taskSessions: DashboardSession[] = taskRuns.map((run) => {
    const conversationId = derived.get(run.id);
    return {
      ...toSessionSummary(run, tasks, describeRunFailure(run, eventsByRun.get(run.id) ?? []).reason),
      updatedAtMs: finiteTimestampMs(run.updatedAt) ?? 0,
      ...(conversationId === undefined ? {} : { conversationId, parentId: conversationId }),
    };
  });
  const childrenByConversation = new Map<string, DashboardSession[]>();
  for (const session of taskSessions) {
    if (session.parentId === undefined) continue;
    const list = childrenByConversation.get(session.parentId) ?? [];
    list.push(session);
    childrenByConversation.set(session.parentId, list);
  }
  // The default legacy thread (turns written without a conversationId) is an
  // ordinary row titled by its first request; it is not pinned and can be hidden.
  // 默认旧线索（未带 conversationId 的历史回合）只是以首请求命名的普通一行：不固定置顶，也可隐藏。
  const mainRecords = turns.filter((turn) => conversationIdOf(turn.conversationId) === MAIN_AGENT_SESSION_ID);
  const mainChildren = childrenByConversation.get(MAIN_AGENT_SESSION_ID) ?? [];
  const showMainRow = !deletedConversationIds.has(MAIN_AGENT_SESSION_ID)
    && (mainRecords.length > 0 || mainChildren.length > 0 || await hasStoredMainConversation(dataDirectory));
  const mainFallbackUpdatedAt = showMainRow && mainRecords.length === 0 && mainChildren.length === 0
    ? (await readConversation(dataDirectory, 1, MAIN_AGENT_SESSION_ID)).at(-1)?.at
    : undefined;
  const mainRows = showMainRow
    ? [conversationRow(MAIN_AGENT_SESSION_ID, mainRecords, mainChildren, storedTitles[MAIN_AGENT_SESSION_ID]?.title, mainFallbackUpdatedAt)]
    : [];
  const pinnedConversationIds = await sessions.pinnedConversationIds();
  const conversationSessions = ([
    ...conversationRowsFromTurns(turns, {
      excludeConversationIds: deletedConversationIds,
      childrenByConversation,
      storedTitles,
    }),
    ...mainRows,
  ]).map((session) => pinnedConversationIds.has(session.id) ? { ...session, pinned: true } : session);
  // Ask the model for short titles for conversations that have none yet, or
  // whose title has not covered the last few turns. Fire-and-forget: this poll
  // never waits on a model call, and the next poll shows the written title.
  // 为尚无标题或标题未覆盖最近几个回合的对话向模型要短标题。后台进行：本次轮询绝不
  // 等待模型调用，下一次轮询即可显示写入的标题。
  const turnsByConversation = new Map<string, MainAgentTurnRecord[]>();
  for (const turn of turns) {
    const id = conversationIdOf(turn.conversationId);
    if (deletedConversationIds.has(id)) continue;
    const list = turnsByConversation.get(id) ?? [];
    list.push(turn);
    turnsByConversation.set(id, list);
  }
  for (const [conversationId, records] of turnsByConversation) {
    scheduleConversationTitle({
      dataDirectory,
      conversationId,
      turns: records,
      ...(storedTitles[conversationId] === undefined ? {} : { stored: storedTitles[conversationId] }),
    });
  }
  // Runs the Main Agent proposed are tasks of the conversation that asked for
  // them, not sibling chats: one request must not read as two conversations in
  // the sidebar, and a task spawned from a new task stays under that task.
  // 主 Agent 提案的 Run 是请求它们的对话的任务，而不是同级对话：一次请求不应在侧栏读成两个
  // 对话，由新任务派生的任务也应留在该任务下。`derived` is computed before the visibility
  // filter so a hidden conversation takes its later runs with it.
  // 列表是对话与它的任务，不是同级会话。
  const allSessions: DashboardSession[] = [...conversationSessions, ...taskSessions]
    .sort((left, right) => right.updatedAtMs - left.updatedAtMs);
  // Legacy builds created a fresh Run every time the owner accepted the same
  // failed-task card. Group those identical failures so the sidebar reflects
  // the one problem that still needs attention, not a wall of copies.
  // 旧版本在所有者每次接受同一张失败任务卡时都会新建 Run。把相同失败聚合起来，
  // 让侧栏显示真正需要处理的那个问题，而不是一墙副本。
  const groupedSessions = groupDuplicateFailures(allSessions);
  // The composer's saved model/effort, read once per dashboard build. A task
  // row inherits its conversation's choice so the row can be opened directly.
  // 输入框保存的模型/强度，每次构建 Dashboard 读一次。任务行继承其对话的选择，使直接打开
  // 任务记录时也能读到。
  const turnChoices = await readTurnChoices(dataDirectory);

  const approvalDetails = new Map<string, { scopes: Scope[]; reason?: string }>();
  for (const run of visibleRuns) {
    const plan = run.planId === undefined ? undefined : state.plans[run.planId];
    const step = plan?.steps.find((candidate) => candidate.id === run.activeStepId);
    const reason = run.activeStepId === undefined ? undefined : approvalReasonFor(events, run.id, run.activeStepId);
    approvalDetails.set(run.id, { scopes: step?.scopes ?? [], ...(reason === undefined ? {} : { reason }) });
  }
  const approvals = mainConversationApprovals(visibleRuns, tasks, approvalDetails);
  // Reviews travel with approvals: both are decisions, and both used to be
  // reachable only by opening the task record the notification pointed at.
  // 复核与审批一起出现：两者都是决定，且过去都只能通过通知指向的任务记录到达。
  const reviews = mainConversationReviews(visibleRuns, tasks, state.verificationByRun, runResultByRun(events));
  const lastToolByRun = new Map<string, { tool: string; occurredAt: string }>();
  for (const event of events) {
    if (event.type !== "agent.tool_started" || event.runId === undefined) continue;
    const tool = asRecord(event.payload).tool;
    if (typeof tool === "string" && tool.length > 0) lastToolByRun.set(event.runId, { tool, occurredAt: event.occurredAt });
  }
  const active = visibleRuns
    .filter((run) => ["planning", "queued", "running", "verifying"].includes(run.status))
    .slice(0, 4)
    .map((run) => {
      const last = lastToolByRun.get(run.id);
      return { ...compactRun(run, tasks), ...(last === undefined ? {} : { currentTool: last.tool, currentToolAt: last.occurredAt }) };
    });
  const subagents = Object.values(state.subagents)
    .filter((subagent) => visibleRunIds.has(subagent.runId))
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    .slice(0, 8)
    .map((subagent) => ({
      runId: subagent.runId,
      title: subagent.title,
      agentId: subagent.agentId,
      role: subagent.role,
      status: subagent.status,
      summary: subagent.summary,
      updatedAt: subagent.updatedAt,
    }));
  const completed = visibleRuns
    .filter((run) => run.status === "completed")
    .slice(0, 4)
    .map((run) => ({ ...compactRun(run, tasks), evidenceCount: (state.evidenceByRun[run.id] ?? []).length }));
  const decidedCandidateIds = new Set(events
    .filter((event) => event.type === "memory.candidate.promoted" || event.type === "memory.candidate.rejected")
    .map((event) => String(asRecord(event.payload).candidateId ?? "")));
  const memories = events
    // Only undecided proposals are current: a rejected candidate is history,
    // and showing it here would keep a work-order copy alive through an API
    // that refreshes on every dashboard poll.
    // 只有未决定的提案才是当前候选：被拒绝的候选属于历史；把它显示在这里会让一份工作单
    // 复制通过每次刷新 Dashboard 都会调用的 API 继续存活。
    .filter((event) => event.type === "memory.candidate.proposed"
      && !decidedCandidateIds.has(String(asRecord(event.payload).id ?? "")))
    .slice(-4)
    .reverse()
    .map((event) => {
      const payload = asRecord(event.payload);
      return {
        summary: typeof payload.summary === "string" ? payload.summary : "The system proposed a memory candidate.",
        confidence: typeof payload.confidence === "string" ? payload.confidence : "unknown",
      };
    });

  return {
    generatedAt: new Date().toISOString(),
    counts: { approvals: approvals.length, reviews: reviews.length, questions: questions.length, active: active.length, completed: visibleRuns.filter((run) => run.status === "completed").length },
    approvals,
    reviews,
    questions: [...questions],
    active,
    subagents,
    completed,
    memories,
    sessions: capSessionRows(groupedSessions, 40).map(({ updatedAtMs: _updatedAtMs, duplicateCount: _duplicateCount, ...summary }) => {
      const choiceId = summary.kind === "conversation" ? summary.id : summary.conversationId ?? summary.parentId;
      const choice = choiceId === undefined ? undefined : turnChoices[choiceId];
      return {
        ...summary,
        ...(choice === undefined ? {} : { turnChoice: { model: choice.model, effort: choice.effort } }),
      };
    }),
    deletedConversations: (await sessions.deletedConversations())
      .map((entry) => {
        const latest = turns
          .filter((turn) => conversationIdOf(turn.conversationId) === entry.id)
          .sort((left, right) => turnTimestampMs(right) - turnTimestampMs(left))
          .at(0);
        return {
          id: entry.id,
          title: latest === undefined ? "已隐藏的对话" : plainText(stripAttachmentManifest(latest.text)).slice(0, 80) || "已隐藏的对话",
          childCount: entry.childRunIds.length,
          at: entry.at,
        };
      }),
    timeline: events.slice(-12).reverse().map(toTimelineItem),
  };
}

type DashboardSession = SessionSummary & { updatedAtMs: number; duplicateCount?: number };

/** A plan that only answers, with nothing to execute. 只作答、没有可执行内容的计划。 */
function isConversationalRun(state: { plans: Record<string, { steps: Array<{ requiredCapabilities?: string[] }> }> }, run: Run): boolean {
  const plan = run.planId === undefined ? undefined : state.plans[run.planId];
  if (plan === undefined || plan.steps.length !== 1) return false;
  const step = plan.steps[0]!;
  return (step.requiredCapabilities ?? []).includes("direct_response");
}

function groupDuplicateFailures(sessions: DashboardSession[]): DashboardSession[] {
  const groups = new Map<string, DashboardSession & { duplicateCount: number }>();
  const result: DashboardSession[] = [];
  for (const session of sessions) {
    const isFailure = session.status === "failed" || session.status === "cancelled";
    // A conversation is a container, not a failed task: merging two tasks with
    // the same title must never make a whole conversation disappear.
    // 对话是容器，不是失败任务：合并两个同名任务绝不能让整个对话消失。
    if (session.kind === "conversation" || !isFailure) {
      result.push(session);
      continue;
    }
    const key = `${session.parentId ?? ""}\u0000${session.status}\u0000${session.title.replace(/\s+/g, " ").trim()}\u0000${session.preview.slice(0, 90)}`;
    const existing = groups.get(key);
    if (existing !== undefined) {
      existing.duplicateCount += 1;
      continue;
    }
    const first = { ...session, duplicateCount: 1 };
    groups.set(key, first);
    result.push(first);
  }
  return result.map((session) => (session.duplicateCount ?? 1) > 1
    ? { ...session, preview: `${session.preview} · 同类失败 ${session.duplicateCount ?? 1} 次` }
    : session);
}

const MAIN_AGENT_SESSION_ID = MAIN_AGENT_DEFAULT_CONVERSATION_ID;

/**
 * Turns this process is currently running, keyed by home and turn id. The
 * ledger row is written only after a capacity slot is granted, so without this
 * reservation a retry during the queue would start a second turn with the same
 * id.
 * 本进程正在运行的回合，以 home 与回合 id 为键。台账行只有在拿到容量槽位后才写入，因此没有
 * 这个预留时，排队期间的重试会以同一 id 启动第二个回合。
 */
const inFlightTurns = new Set<string>();

function turnKey(dataDirectory: string, turnId: string): string {
  return `${dataDirectory}\u0000${turnId}`;
}

type OwnerHistoryMessage = Awaited<ReturnType<typeof readConversation>>[number];

function summarizeOwnerConversation(
  history: OwnerHistoryMessage[],
  turns: MainAgentTurnRecord[],
  conversationId: string = MAIN_AGENT_SESSION_ID,
): DashboardSession | undefined {
  if (history.length === 0) {
    const latestTurn = [...turns]
      .sort((left, right) => Date.parse(left.completedAt ?? left.startedAt) - Date.parse(right.completedAt ?? right.startedAt))
      .at(-1);
    return latestTurn === undefined ? undefined : toMainAgentTurnSummary(latestTurn, conversationId);
  }
  const ordered = [...history].sort((left, right) => left.at.localeCompare(right.at));
  const latestUser = [...ordered].reverse().find((message) => message.speaker === "user");
  const latestAssistant = [...ordered].reverse().find((message) => message.speaker === "assistant");
  const latestAt = ordered.at(-1)?.at ?? new Date().toISOString();
  const latestTurn = [...turns]
    .sort((left, right) => Date.parse(left.completedAt ?? left.startedAt) - Date.parse(right.completedAt ?? right.startedAt))
    .at(-1);
  const terminalAfterReply = latestTurn !== undefined
    && latestTurn.status !== "completed"
    && Date.parse(latestTurn.startedAt) >= Date.parse(latestAssistant?.at ?? "1970-01-01T00:00:00.000Z");
  const display = latestTurn !== undefined
    ? describeFailureForOwner(latestTurn.error)
    : undefined;
  return {
    id: conversationId,
    title: stripAttachmentManifest(latestUser?.text ?? "").replace(/\s+/g, " ").trim().slice(0, 80) || "Main Agent 对话",
    updatedAt: latestTurn !== undefined && Date.parse(latestTurn.completedAt ?? latestTurn.startedAt) > Date.parse(latestAt)
      ? latestTurn.completedAt ?? latestTurn.startedAt
      : latestAt,
    updatedAtMs: Math.max(
      Date.parse(latestAt),
      latestTurn === undefined ? 0 : Date.parse(latestTurn.completedAt ?? latestTurn.startedAt),
    ),
    status: terminalAfterReply
      ? latestTurn.status === "started"
        ? "running"
        : display?.cancelled === true
          ? "cancelled"
          : "failed"
      : "completed",
    preview: terminalAfterReply
      ? latestTurn.status === "started"
        ? "这轮对话仍在本地运行时中推进。"
        : display?.cancelled === true
          ? `${display.summary}${display.guidance}`
          : `异常中断：${display?.summary ?? "本轮没有完成"}`
      : latestAssistant?.text.replace(/\s+/g, " ").trim().slice(0, 80) || "这轮对话没有返回文字",
  };
}

/** Parse a timestamp only when it is usable; malformed ledger rows fall back to epoch. 仅在时间戳可用时解析；损坏的台账行回退到 epoch。 */
function finiteTimestampMs(value: string | undefined): number | undefined {
  if (value === undefined || value.length === 0) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** One turn's ordering timestamp, preferring a finite completedAt over startedAt. 单个回合的排序时间，优先使用有限的 completedAt，再回退 startedAt。 */
function turnTimestampMs(turn: Pick<MainAgentTurnRecord, "startedAt" | "completedAt">): number {
  return finiteTimestampMs(turn.completedAt) ?? finiteTimestampMs(turn.startedAt) ?? 0;
}

/** One conversation title rule shared by the sidebar row and the session header. 侧栏行与会话顶部共用的标题规则。 */
function conversationTitle(storedTitle: string | undefined, fallback: string): string {
  return storedTitle !== undefined && storedTitle.trim().length > 0 ? storedTitle : fallback;
}

function toMainAgentTurnSummary(
  turn: MainAgentTurnRecord,
  conversationId: string = MAIN_AGENT_SESSION_ID,
): SessionSummary & { updatedAtMs: number } {
  const updatedAtMs = turnTimestampMs(turn);
  const updatedAt = new Date(updatedAtMs).toISOString();
  const display = turn.status === "failed" || turn.status === "interrupted"
    ? describeFailureForOwner(turn.error)
    : undefined;
  return {
    id: conversationId,
    title: plainText(stripAttachmentManifest(turn.text)).slice(0, 80) || (stripAttachmentManifest(turn.text).length < turn.text.length ? "附件对话" : "Main Agent conversation"),
    status: turn.status === "completed"
      ? "completed"
      : turn.status === "started"
        ? "running"
        : display?.cancelled === true
          ? "cancelled"
          : "failed",
    updatedAt,
    updatedAtMs,
    preview: turn.status === "failed" || turn.status === "interrupted"
      ? display?.cancelled === true
        ? `${display.summary}${display.guidance}`
        : `异常中断：${display?.summary ?? "本轮没有完成"}`
      : turn.reply?.trim()
        ? plainText(turn.reply).slice(0, 120)
        : "本轮没有返回文字",
  };
}

/**
 * One row for every conversation, with the Runs it dispatched as children.
 *
 * The row's title is the first request, so the sidebar does not rename a thread
 * every turn; the preview and status follow the latest turn or child.
 * A hidden conversation stays hidden.
 * 每个对话一行，派发的 Run 作为子行。
 *
 * 标题取第一个请求，侧栏不会每回合重命名线索；预览与状态跟随最近的回合或子任务。
 * 被隐藏的对话保持隐藏。
 */
function conversationRowsFromTurns(
  turns: readonly MainAgentTurnRecord[],
  options: {
    excludeConversationIds: ReadonlySet<string>;
    childrenByConversation: ReadonlyMap<string, readonly DashboardSession[]>;
    storedTitles?: Readonly<Record<string, ConversationTitleRecord>>;
  },
): DashboardSession[] {
  const turnsByConversation = new Map<string, MainAgentTurnRecord[]>();
  for (const turn of turns) {
    const id = conversationIdOf(turn.conversationId);
    if (id === MAIN_AGENT_SESSION_ID || options.excludeConversationIds.has(id)) continue;
    const list = turnsByConversation.get(id) ?? [];
    list.push(turn);
    turnsByConversation.set(id, list);
  }
  // Only the turn ledger can open a conversation view. A run whose derived
  // conversation has no turn row is shown as a standalone task by the UI, not
  // as a conversation row that would 404 when selected.
  // 只有回合台账能打开对话视图。派生对话没有回合行的 Run 由界面按独立任务显示，
  // 而不是生成一条点开就 404 的对话行。
  const ids = new Set(turnsByConversation.keys());
  ids.delete(MAIN_AGENT_SESSION_ID);
  return [...ids].map((conversationId) => conversationRow(
    conversationId,
    turnsByConversation.get(conversationId) ?? [],
    options.childrenByConversation.get(conversationId) ?? [],
    options.storedTitles?.[conversationId]?.title,
  ));
}

/** One conversation row built from its ledger turns and dispatched children. 由台账回合与派发子行构建的对话行。 */
function conversationRow(
  conversationId: string,
  records: readonly MainAgentTurnRecord[],
  children: readonly DashboardSession[],
  storedTitle?: string,
  fallbackUpdatedAt?: string,
): DashboardSession {
  const ordered = [...records]
    .sort((left, right) => turnTimestampMs(left) - turnTimestampMs(right));
  const first = ordered[0];
  const latest = ordered.at(-1);
  const sortedChildren = [...children]
    .sort((left, right) => right.updatedAtMs - left.updatedAtMs);
  // Children are sorted newest first, so the earliest one is last and names
  // a thread that has runs but no turn ledger row.
  // 子行按最新在前排序，最早的一条在末尾；没有回合台账行的线程用它命名。
  const firstChild = sortedChildren.at(-1);
  const fallbackTitle = first === undefined
    ? firstChild?.title ?? "Main Agent 对话"
    : toMainAgentTurnSummary(first, conversationId).title;
  const title = conversationTitle(storedTitle, fallbackTitle);
  const status = conversationStatus(latest, sortedChildren);
  const updatedAtMs = Math.max(
    latest === undefined ? finiteTimestampMs(fallbackUpdatedAt) ?? 0 : turnTimestampMs(latest),
    ...sortedChildren.map((child) => Number.isFinite(child.updatedAtMs) ? child.updatedAtMs : 0),
  );
  return {
    id: conversationId,
    title,
    status,
    updatedAt: new Date(updatedAtMs).toISOString(),
    preview: ordered.length === 0 && sortedChildren.length === 0
      ? ""
      : conversationPreview(status, ordered, sortedChildren),
    kind: "conversation" as const,
    childCount: sortedChildren.length,
    updatedAtMs,
  };
}

/** A Run still occupying a slot or waiting on the owner. 仍占槽位或等待所有者的 Run 状态。 */
const ACTIVE_RUN_STATUSES = new Set(["planning", "queued", "running", "verifying"]);

/**
 * The row status is an aggregate, in the order that matters to the owner:
 * a pending decision, then work in flight, then the newest outcome.
 * 行状态是聚合状态，按所有者关心的顺序：待决定、进行中、最新结果。
 */
function conversationStatus(
  latestTurn: MainAgentTurnRecord | undefined,
  children: readonly { status: string; updatedAtMs: number }[],
): string {
  if (children.some((child) => child.status === "waiting_approval")) return "waiting_approval";
  if (children.some((child) => child.status === "waiting_review")) return "waiting_review";
  // The conversation's own last turn is what the owner needs to see; an active
  // child it spawned is still running, but the turn did not answer. Waiting
  // children still outrank the failure, because they need a decision.
  // 对话自己的上一回合才是所有者需要看到的状态；它派发的活跃子任务仍在运行，但回合没有给出
  // 回答。等待中的子任务仍然优先于失败，因为它们需要决定。
  if (latestTurn !== undefined
    && (latestTurn.status === "failed" || latestTurn.status === "interrupted")) {
    return describeFailureForOwner(latestTurn.error).cancelled ? "cancelled" : "failed";
  }
  // A live turn is work in flight and outranks an older child's late failure.
  // 正在运行的回合属于进行中的工作，优先于旧子任务迟到的失败。
  if (latestTurn?.status === "started") return "running";
  if (children.some((child) => ACTIVE_RUN_STATUSES.has(child.status))) return "running";
  const latestChild = [...children].sort((left, right) => right.updatedAtMs - left.updatedAtMs)[0];
  const childAt = latestChild?.updatedAtMs ?? 0;
  const turnAt = latestTurn === undefined ? 0 : turnTimestampMs(latestTurn);
  // An older child failure followed by a completed turn is history, not the
  // row's current state. 子任务较早的失败之后回合已完成，那是历史，不是行当前的状态。
  if (latestChild !== undefined && childAt >= turnAt
    && (latestChild.status === "failed" || latestChild.status === "cancelled")) {
    return latestChild.status === "cancelled" ? "cancelled" : "failed";
  }
  return "completed";
}

function conversationPreview(
  status: string,
  records: readonly MainAgentTurnRecord[],
  children: readonly DashboardSession[],
): string {
  const waitingApproval = children.filter((child) => child.status === "waiting_approval").length;
  if (waitingApproval > 0) return `${waitingApproval} 个任务等待你的确认`;
  const waitingReview = children.filter((child) => child.status === "waiting_review").length;
  if (waitingReview > 0) return `${waitingReview} 个任务等待你的复核`;
  const active = children.filter((child) => ACTIVE_RUN_STATUSES.has(child.status)).length;
  const latestTurn = records.at(-1);
  // A failed turn is the conversation's latest answer, even while a child it
  // spawned keeps working. Say both instead of letting the active count hide
  // the failure. 失败回合是对话最新的回答，即使它派发的子任务仍在工作。两者都说出来，
  // 而不是让活跃计数藏起失败。
  if (latestTurn !== undefined
    && (latestTurn.status === "failed" || latestTurn.status === "interrupted")) {
    const failure = toMainAgentTurnSummary(latestTurn).preview;
    return active > 0 ? `${failure} · ${active} 个任务仍在执行` : failure;
  }
  if (active > 0) return `${active} 个任务正在执行`;
  if (latestTurn?.status === "started") return "这轮对话仍在本地运行时中推进。";
  const latestChild = [...children].sort((left, right) => right.updatedAtMs - left.updatedAtMs)[0];
  const turnAt = latestTurn === undefined ? 0 : turnTimestampMs(latestTurn);
  if (latestChild !== undefined && latestChild.updatedAtMs > turnAt) return latestChild.preview;
  if (latestTurn === undefined) return "这轮对话没有返回文字";
  return toMainAgentTurnSummary(latestTurn).preview;
}

/**
 * Cap root sessions, not rows: a conversation's children travel with it so a
 * slice cannot orphan a task. Waiting roots are retained before the remaining
 * roots compete by recency.
 * 按根会话截断，而不是按行：对话的子行随它一起保留，切片不会让任务失去父行。
 * 等待决定的根优先保留，其余根会话按最近活跃排序竞争剩余名额。
 */
function capSessionRows(sessions: readonly DashboardSession[], limit: number): DashboardSession[] {
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const hasConversationParent = (session: DashboardSession): boolean =>
    session.parentId !== undefined
    && byId.get(session.parentId)?.kind === "conversation";
  const roots = sessions.filter((session) => !hasConversationParent(session));
  const orderedRoots = [...roots]
    .sort((left, right) => right.updatedAtMs - left.updatedAtMs);
  const isWaiting = (session: DashboardSession): boolean =>
    session.status === "waiting_approval" || session.status === "waiting_review";
  const waitingRootIds = new Set(orderedRoots
    .filter((root) => isWaiting(root) || sessions.some((child) => child.parentId === root.id && isWaiting(child)))
    .map((root) => root.id));
  const waitingRoots = orderedRoots.filter((root) => waitingRootIds.has(root.id));
  const regularRoots = orderedRoots.filter((root) => !waitingRootIds.has(root.id));
  const pinnedRoots = regularRoots.filter((root) => root.pinned === true);
  const recentRoots = regularRoots.filter((root) => root.pinned !== true);
  const remaining = Math.max(0, limit - waitingRoots.length);
  const keptPinned = pinnedRoots.slice(0, remaining);
  const keptRoots = [
    ...waitingRoots,
    ...keptPinned,
    ...recentRoots.slice(0, Math.max(0, remaining - keptPinned.length)),
  ].sort((left, right) => right.updatedAtMs - left.updatedAtMs);
  const keptIds = new Set(keptRoots.map((session) => session.id));
  const children = sessions.filter((session) => {
    const parentId = session.parentId;
    return parentId !== undefined && hasConversationParent(session) && keptIds.has(parentId);
  });
  return [...keptRoots, ...children].sort((left, right) => right.updatedAtMs - left.updatedAtMs);
}

async function buildMainAgentConversation(
  dataDirectory: string,
  conversationId: string = MAIN_AGENT_SESSION_ID,
  options: { runIds?: ReadonlySet<string>; conversationIds?: ReadonlySet<string>; workspacePath?: string } = {},
  loadView: () => Promise<RuntimeView> = () => loadRuntimeView(dataDirectory),
): Promise<SessionView> {
  const [ownerHistory, turnRecords, runtimeView, storedTitles] = await Promise.all([
    readConversation(dataDirectory, 500, conversationId),
    readMainAgentTurnRecords(dataDirectory),
    loadView(),
    readConversationTitles(dataDirectory),
  ]);
  // History is already scoped to this conversation; legacy Pi files appear only
  // for the main conversation inside readConversation.
  // 历史已按本对话过滤；旧 Pi 文件只会在主对话的 readConversation 结果中出现。
  const history = ownerHistory;
  const isMainConversation = conversationId === MAIN_AGENT_SESSION_ID;
  const { runs, tasks, state, events: journalEvents } = runtimeView;
  const derived = mainAgentRunConversations(journalEvents);
  // A hidden run, or a run whose whole conversation is hidden, is not this
  // conversation's control surface even if its record still exists.
  // 被隐藏的 Run，或其整个对话被隐藏的 Run，即使记录仍在，也不属于本对话的操作面。
  const visibleRuns = runs.filter((run) => !(options.runIds?.has(run.id) ?? false)
    && !(options.conversationIds?.has(derived.get(run.id) ?? "") ?? false));
  const visibleRunIds = new Set(visibleRuns.map((run) => run.id));
  const auditByTurn = new Map(projectTurnAudits(journalEvents).map((turn) => [turnAuditKey(turn.conversationId, turn.turnId), turn]));
  const runById = new Map(visibleRuns.map((run) => [run.id, run]));
  const conversationRunIds = new Set(
    [...derived].filter(([, owner]) => owner === conversationId).map(([runId]) => runId),
  );
  const conversationRuns = visibleRuns.filter((run) => conversationRunIds.has(run.id));
  const turns = turnRecords
    .filter((record) => conversationIdOf(record.conversationId) === conversationId)
    .sort((left, right) => Date.parse(left.startedAt) - Date.parse(right.startedAt));
  // The log is the main pane for a conversation: one entry per turn, with the
  // context the model was given and the work the turn dispatched. The ledger is
  // the index (it survives a journal outage); the journal adds tools, prompt
  // materials and compactions. The newest turns are enough for the pane; older
  // ones stay searchable in the audit tab, so the session poll stays bounded.
  // 日志是对话的主界面：每个回合一条，带模型拿到的上下文与本回合派发的工作。台账是索引
  // （Journal 故障时仍在）；Journal 补充工具、提示词材料与压缩。面板只需最近的回合；更早的
  // 仍可在审计页搜索，因此会话轮询的大小是有界的。
  const visibleTurns = turns.slice(-TURN_LOG_LIMIT);
  const turnsOmitted = Math.max(0, turns.length - visibleTurns.length);
  const turnLog: MainAgentTurnLogEntry[] = [];
  let priorCompletedTurns = turns.slice(0, turnsOmitted)
    .filter((record) => record.status === "completed" && (record.reply ?? "").trim().length > 0).length;
  for (const record of visibleTurns) {
    const audit = auditByTurn.get(turnAuditKey(conversationId, record.id));
    const durationMs = audit?.durationMs
      ?? (record.completedAt === undefined ? undefined : Math.max(0, Date.parse(record.completedAt) - Date.parse(record.startedAt)));
    const failure = record.status === "failed" || record.status === "interrupted"
      ? describeFailureForOwner(record.error)
      : undefined;
    turnLog.push({
      id: record.id,
      kind: "turn",
      input: capTurnLogText(record.text),
      status: record.status,
      startedAt: record.startedAt,
      ...(record.completedAt === undefined ? {} : { completedAt: record.completedAt }),
      ...(durationMs === undefined ? {} : { durationMs }),
      ...(record.reply === undefined ? {} : { reply: capTurnLogText(record.reply) }),
      ...(record.error === undefined ? {} : { error: record.error }),
      ...(failure === undefined ? {} : {
        errorSummary: failure.summary,
        errorGuidance: failure.guidance,
        errorCancelled: failure.cancelled,
      }),
      ...(audit?.modelId === undefined ? {} : { modelId: audit.modelId }),
      ...(audit?.provider === undefined ? {} : { provider: audit.provider }),
      ...(audit?.effort === undefined ? {} : { effort: audit.effort }),
      ...(audit?.promptMaterialHash === undefined ? {} : { promptMaterialHash: audit.promptMaterialHash }),
      ...(audit?.snapshot === undefined ? {} : { snapshot: audit.snapshot }),
      compactions: audit?.compactions ?? [],
      toolCalls: audit?.toolCalls ?? [],
      priorTurns: Math.min(priorCompletedTurns, MAIN_AGENT_HISTORY_TURNS),
      priorTurnsOmitted: Math.max(0, priorCompletedTurns - MAIN_AGENT_HISTORY_TURNS),
      // A run hidden from the sidebar is still evidence of a dispatch, but it
      // has no openable session: the entry says so instead of rendering a
      // button that leads to a 404.
      // 从侧栏隐藏的 Run 仍是派发的证据，但没有可打开的会话：条目标明这一点，而不是渲染一个
      // 指向 404 的按钮。
      spawnedRuns: (audit?.spawnedRunIds ?? []).map((id) => {
        const run = runById.get(id);
        return run === undefined
          ? { id, hidden: true as const }
          : { id, title: plainText(titleFor(run, tasks)).slice(0, 90), status: run.status };
      }),
      journaled: audit !== undefined,
    });
    if (record.status === "completed" && (record.reply ?? "").trim().length > 0) priorCompletedTurns += 1;
  }
  // Legacy Pi history predates the turn ledger: no turn id, no tools, no prompt
  // snapshot, but still the main conversation's record. A history message is
  // covered only when a turn's ledger row actually reproduces it — same role,
  // same text, inside a clamped window. Time alone is not identity: an old Pi
  // writer finishing during a native turn must not lose its answer.
  // 旧 Pi 历史早于回合台账：没有回合 id、没有工具、没有提示词快照，但仍是主对话的记录。
  // 只有台账行真正复现的旧消息才算被覆盖——角色与文本相同，且落在夹紧的窗口内。时间不是
  // 身份：旧 Pi 写入者在原生回合进行期间完成时，它的回答不能丢。
  const turnWindows = turns.flatMap((record) => {
    const start = Date.parse(record.startedAt);
    if (!Number.isFinite(start)) return [];
    const completed = record.completedAt === undefined ? Date.now() : Date.parse(record.completedAt);
    const end = Number.isFinite(completed) ? completed : start;
    return [{
      start: Math.min(start, end),
      end: Math.max(start, end) + 10_000,
      user: record.text.trim(),
      assistant: (record.reply ?? "").trim(),
    }];
  });
  const legacyHistory = history.filter((message) => {
    const at = Date.parse(message.at);
    if (!Number.isFinite(at)) return true;
    const text = message.text.trim();
    // The synthetic ledger entry is capped at MAX_TEXT_PER_ENTRY, so a long
    // turn's history row is a prefix of the ledger text; that prefix still
    // identifies the same message.
    // 合成台账条目有 MAX_TEXT_PER_ENTRY 上限，因此长回合的历史行是台账文本的前缀；这个
    // 前缀仍标识同一条消息。
    const matches = (candidate: string): boolean => candidate === text
      || (text.length > 0 && candidate.startsWith(text));
    return !turnWindows.some((window) => at >= window.start && at <= window.end
      && (message.speaker === "user" ? matches(window.user) : matches(window.assistant)));
  });
  turnLog.push(...legacyHistoryLog(legacyHistory));
  turnLog.sort((left, right) => left.startedAt.localeCompare(right.startedAt));
  const messages: ConversationMessage[] = history.map((message, index) => ({
    id: `history-${index}-${message.session}-${message.at}`,
    role: message.speaker === "user" ? "person" : "clone",
    text: message.text,
    occurredAt: message.at,
  }));
  for (const turn of turns) {
    const at = turn.completedAt ?? turn.startedAt;
    const started = Date.parse(turn.startedAt);
    const ended = Date.parse(turn.completedAt ?? new Date().toISOString()) + 10_000;
    const hasStoredAssistantReply = history.some((message) => (
      message.speaker === "assistant"
      && Date.parse(message.at) >= started
      && Date.parse(message.at) <= ended
      && message.text.trim().length > 0
    ));
    const hasStoredUserMessage = history.some((message) => (
      message.speaker === "user"
      && Date.parse(message.at) >= started
      && Date.parse(message.at) <= ended
    ));
    // The native ledger is the task's transcript, including what the owner
    // asked. Legacy Pi files supply their own user messages, so a turn window
    // that already has one does not add a second copy.
    // 原生台账就是任务的转录，包括所有者问了什么。旧 Pi 文件自带 user 消息，因此回合窗口里
    // 已有 user 消息时不再补第二份。
    if (!hasStoredUserMessage && turn.text.trim().length > 0) {
      messages.push({
        id: `turn-user-${turn.id}`,
        role: "person",
        text: turn.text,
        occurredAt: turn.startedAt,
      });
    }
    if (hasStoredAssistantReply) continue;
    if (turn.status === "failed" || turn.status === "interrupted") {
      const display = describeFailureForOwner(turn.error);
      messages.push({
        id: `turn-failed-${turn.id}`,
        role: "clone",
        text: display.cancelled
          ? `${display.summary}${display.guidance}`
          : `本次对话异常中断：${display.summary}\n\n下一步：${display.guidance}`,
        occurredAt: at,
        ...(display.cancelled ? {} : { tone: "warning" as const }),
      });
    } else if (turn.status === "started") {
      messages.push({
        id: `turn-running-${turn.id}`,
        role: "clone",
        text: "这轮对话仍在本地运行时中推进。",
        occurredAt: at,
      });
    } else if (turn.reply !== undefined && turn.reply.trim().length > 0) {
      messages.push({
        id: `turn-reply-${turn.id}`,
        role: "clone",
        text: turn.reply,
        occurredAt: at,
      });
    } else {
      messages.push({
        id: `turn-empty-${turn.id}`,
        role: "clone",
        text: "本轮模型没有返回文字说明。",
        occurredAt: at,
        tone: "warning",
      });
    }
  }
  // Work updates are merged into the same thread by time, so a task that finished
  // while the owner was away reads as part of the conversation, not as a status.
  // Each update belongs to the conversation whose run settled; a legacy update
  // without an id belongs to the main conversation.
  // 工作更新按时间合入同一条线程：所有者不在时完成的任务读起来是对话的一部分，而不是状态。
  // 每条更新属于其 Run 落定的对话；没有 id 的旧更新属于主对话。
  const workUpdates = await readWorkUpdates(dataDirectory);
  const latestTurnEntry = turnLog.at(-1);
  const currentWindowStart = latestTurnEntry === undefined
    ? Number.NEGATIVE_INFINITY
    : (Date.parse(latestTurnEntry.startedAt) || 0);
  for (const update of workUpdates) {
    if (conversationIdOf(update.conversationId) !== conversationId) continue;
    messages.push({
      id: `work-${update.id}`,
      role: "clone",
      text: describeWorkUpdate(update),
      occurredAt: update.at,
      ...(update.status === "failed" || update.status === "waiting_review" ? { tone: "warning" as const } : {}),
      workStatus: update.status,
    });
  }
  // A Run a Main Agent turn dispatched returns its own answer to the thread.
  // The turn record has the reply, not the run's result; without this the owner
  // reads a status note and must open the task record to find the content.
  // Main Agent 回合派发的 Run 把自己的回答带回线程。回合记录只有回复，没有 Run 的结果；
  // 没有这一段，所有者读到的是状态说明，必须打开任务记录才能找到正文。
  const workUpdateRunIds = new Set(workUpdates.map((update) => update.runId));
  const resultsByRun = runResultByRun(journalEvents);
  const resultRunIds = new Set<string>();
  for (const spawned of latestTurnEntry?.spawnedRuns ?? []) resultRunIds.add(spawned.id);
  for (const run of conversationRuns) {
    if (Date.parse(run.updatedAt) >= currentWindowStart) resultRunIds.add(run.id);
  }
  for (const runId of resultRunIds) {
    if (workUpdateRunIds.has(runId)) continue;
    const run = runById.get(runId);
    const result = resultsByRun[runId];
    if (run === undefined || result === undefined) continue;
    const status = run.status;
    if (status !== "completed" && status !== "failed" && status !== "cancelled" && status !== "waiting_review") continue;
    const spawned = latestTurnEntry?.spawnedRuns.find((candidate) => candidate.id === runId);
    const title = spawned?.title ?? tasks[run.taskId]?.title ?? "任务";
    messages.push({
      id: `run-result-${runId}`,
      role: "clone",
      text: `任务「${title}」${status === "completed" ? "已完成" : status === "failed" ? "失败" : status === "waiting_review" ? "等待你复核" : "已取消"}，结果：\n\n${result.summary}`,
      occurredAt: result.occurredAt,
      ...(status === "failed" || status === "waiting_review" ? { tone: "warning" as const } : {}),
      workStatus: status,
    });
    workUpdateRunIds.add(runId);
  }
  messages.sort((left, right) => left.occurredAt.localeCompare(right.occurredAt));
  const summary = summarizeOwnerConversation(history, turns, conversationId);
  const sessionSummary: SessionSummary = summary === undefined
    ? {
        id: conversationId,
        title: "新的对话",
        kind: "conversation",
        status: "completed",
        updatedAt: new Date().toISOString(),
        preview: "从一个清晰的意图开始",
      }
    : (() => {
        const { updatedAtMs: _updatedAtMs, duplicateCount: _duplicateCount, ...value } = summary;
        return { ...value, kind: "conversation" as const };
      })();
  // The sidebar row and this view must agree on the thread's current state.
  // The row aggregates the latest turn with the Runs' states; the pane uses the
  // same rule and the first request as its stable name for every conversation.
  // 侧栏行与本视图必须对线程的当前状态给出一致答案。行把最近回合与 Run 状态聚合；面板用同一
  // 规则，并以第一个请求作为所有对话的稳定名称。
  sessionSummary.status = conversationStatus(
    turns.at(-1),
    conversationRuns.map((run) => ({ status: run.status, updatedAtMs: finiteTimestampMs(run.updatedAt) ?? 0 })),
  );
  sessionSummary.childCount = conversationRuns.length;
  const firstRequestTitle = plainText(stripAttachmentManifest(turns[0]?.text ?? sessionSummary.title)).slice(0, 80) || sessionSummary.title;
  sessionSummary.title = conversationTitle(storedTitles[conversationId]?.title, firstRequestTitle);
  const latestRunAt = conversationRuns.reduce((latest, run) => Math.max(latest, Date.parse(run.updatedAt) || 0), 0);
  const updatedAtMs = Math.max(Date.parse(sessionSummary.updatedAt) || 0, latestRunAt);
  sessionSummary.updatedAt = new Date(updatedAtMs).toISOString();
  const latestUser = [...history].reverse().find((message) => message.speaker === "user");
  // The default legacy thread also surfaces every waiting run so global
  // decisions stay visible after unpinning it; other conversations list their own.
  // 默认旧线索同时汇总所有等待中的 Run，使取消固定置顶后全局待决定事项仍然可见；其他对话列出自己的。
  // A decision that exists but is invisible is a decision missed.
  // 存在但看不见的决定等于漏掉的决定。
  // 拒绝/裁判理由与最后一条持久结果。
  // 拒绝/裁判理由与最后一条持久结果。
  const approvals: SessionView["approvals"] = conversationRuns
    .filter((run) => run.status === "waiting_approval" && run.activeStepId !== undefined)
    .map((run) => {
      const stepId = run.activeStepId!;
      const plan = run.planId === undefined ? undefined : state.plans[run.planId];
      const step = plan?.steps.find((candidate) => candidate.id === stepId);
      const reason = approvalReasonFor(journalEvents, run.id, stepId);
      return {
        runId: run.id,
        stepId,
        ...(step === undefined ? {} : { title: displayPlanStepTitle(step.title) }),
        description: step?.risk === "external_side_effect" || step?.risk === "irreversible"
          ? "这一步会影响外部系统；确认后才会继续。"
          : "下一步需要你的确认才会继续。",
        scopes: step?.scopes ?? [],
        ...(reason === undefined ? {} : { reason }),
      };
    });
  const reviews: NonNullable<SessionView["reviews"]> = mainConversationReviews(
    conversationRuns,
    tasks,
    state.verificationByRun,
    runResultByRun(journalEvents),
  );
  // Only the latest turn and runs still in flight are current work. An old
  // failed subagent belongs to its task record, not to the card the owner
  // reads during the next turn.
  // 只有最近一回合与仍在进行的 Run 属于当前工作。旧的失败子 Agent 属于它的任务记录，
  // 不属于所有者在下一回合读的卡片。
  const currentRunIds = new Set<string>();
  for (const run of conversationRuns) {
    if (["planning", "queued", "running", "verifying", "waiting_approval", "waiting_review"].includes(run.status)) currentRunIds.add(run.id);
  }
  for (const spawned of latestTurnEntry?.spawnedRuns ?? []) currentRunIds.add(spawned.id);
  const subagents = Object.values(state.subagents)
    .filter((subagent) => visibleRunIds.has(subagent.runId)
      && (isMainConversation || conversationRunIds.has(subagent.runId))
      && (currentRunIds.has(subagent.runId) || Date.parse(subagent.updatedAt) >= currentWindowStart))
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    .slice(0, 8)
    .map((subagent) => {
      // The evidence this work order produced, so the row can explain itself
      // without opening the run's task record. Capped: the panel is a summary,
      // not the full trace. 该工作单产出的证据，使行无需打开 Run 的任务记录就能解释自己。
      // 有上限：面板是摘要，不是完整轨迹。
      const evidence = (state.evidenceByRun[subagent.runId] ?? [])
        .filter((item) => item.workOrderId === subagent.workOrderId || item.stepId === subagent.stepId)
        .slice(-5)
        .map((item) => ({
          kind: item.kind,
          summary: item.summary,
          ...(item.locator === undefined ? {} : { locator: item.locator }),
        }));
      // The decision belongs where the failure is visible. A work order that
      // needs the owner carries the run-level verification so the conversation
      // can show accept/reject without opening the task record.
      // 决定属于失败可见的地方。需要所有者的工作单带上 Run 级验证，使对话无需打开任务记录
      // 就能显示接受/拒绝。
      const run = state.runs[subagent.runId];
      const verification = state.verificationByRun[subagent.runId];
      const review = run?.status === "waiting_review" && verification?.needsReview === true
        ? {
            runId: subagent.runId,
            summary: verification.summary,
            unverifiedCriteria: verification.unverifiedCriteria ?? [],
          }
        : undefined;
      return {
        // The record this row belongs to. A conversation aggregates subagents
        // from several runs; without the run id the UI cannot open the one whose
        // record explains a failure. 这一行所属的记录。对话会聚合多个 Run 的子 Agent；
        // 没有 Run id，界面无法打开解释失败的记录。
        runId: subagent.runId,
        id: subagent.id,
        title: subagent.title,
        agentId: subagent.agentId,
        role: subagent.role,
        providerId: subagent.providerId ?? "unknown",
        status: subagent.status,
        ...(subagent.summary === undefined ? {} : { summary: subagent.summary }),
        ...(evidence.length === 0 ? {} : { evidence }),
        ...(review === undefined ? {} : { review }),
        updatedAt: subagent.updatedAt,
      };
    });
  const finalSummary = approvals.length === 0 && reviews.length === 0
    ? sessionSummary
    : {
        ...sessionSummary,
        status: approvals.length > 0 ? "waiting_approval" : "waiting_review",
        preview: approvals.length > 0
          ? `${approvals.length} 个任务等待你的确认。`
          : `${reviews.length} 个任务等待你的复核。`,
      };
  // What this conversation produced, scoped to its own runs so another
  // conversation's artifacts never appear on its cards. A lookup failure
  // leaves the cards empty instead of failing the session poll.
  // 本对话产出的成果，只限它自己的 Run，使其他对话的产物不会出现在卡片上。读取失败时卡片
  // 为空，而不是让会话轮询失败。
  const deliverables = await sessionDeliverables({
    events: journalEvents,
    workspacePath: options.workspacePath,
    runIds: conversationRunIds,
    runTitles: new Map(conversationRuns.map((run) => [run.id, titleFor(run, tasks)])),
    conversationByRun: derived,
  });
  return {
    ...finalSummary,
    fileChanges: changeCards(dataDirectory, conversationRuns, run => titleFor(run, tasks)),
    deliverables,
    query: latestUser?.text ?? turns.at(-1)?.text ?? "",
    evidenceCount: 0,
    evidence: [],
    subagents,
    approvals,
    reviews,
    messages,
    turns: turnLog,
    turnsOmitted,
    recalledMemories: [],
    activity: [],
    trace: [],
  };
}

/**
 * Legacy history messages, folded into log entries: a user message opens an
 * entry and the assistant messages after it are its reply. An assistant message
 * with no preceding user message is its own entry, so nothing is dropped.
 * 旧历史消息折叠成日志条目：user 消息开启条目，其后的 assistant 消息是它的回复。没有前置
 * user 消息的 assistant 消息自成一条，因此什么都不会丢。
 */
function legacyHistoryLog(messages: ReadonlyArray<{ session: string; at: string; speaker: "user" | "assistant"; text: string }>): MainAgentTurnLogEntry[] {
  const entries: MainAgentTurnLogEntry[] = [];
  let current: MainAgentTurnLogEntry | undefined;
  const open = (message: { session: string; at: string; text: string }, input: string): MainAgentTurnLogEntry => ({
    id: `history-${message.session}-${message.at}`,
    kind: "history",
    input,
    status: "info",
    startedAt: message.at,
    compactions: [],
    toolCalls: [],
    priorTurns: 0,
    priorTurnsOmitted: 0,
    spawnedRuns: [],
    journaled: false,
  });
  for (const message of messages) {
    if (message.speaker === "user") {
      if (current !== undefined) entries.push(current);
      current = open(message, message.text);
      continue;
    }
    if (current === undefined) {
      current = { ...open(message, ""), reply: message.text };
      continue;
    }
    current.reply = current.reply === undefined ? message.text : `${current.reply}\n\n${message.text}`;
  }
  if (current !== undefined) entries.push(current);
  return entries;
}

async function buildSession(
  dataDirectory: string,
  runId: string,
  settings: { agents: Array<{ id: string; providerId: string }> },
  loadView: () => Promise<RuntimeView> = () => loadRuntimeView(dataDirectory),
  workspacePath?: string,
): Promise<SessionView> {
  const { events, state, tasks, runs } = await loadView();
  const run = runs.find((candidate) => candidate.id === runId);
  if (run === undefined) {
    throw new Error("The requested local session does not exist.");
  }

  const task = tasks[run.taskId];
  const trigger = events.find((event) => event.type === "trigger.received" && asRecord(event.payload).id === task?.triggerId);
  const query = typeof asRecord(trigger?.payload).summary === "string" ? String(asRecord(trigger?.payload).summary) : titleFor(run, tasks);
  const providerByRole = new Map(settings.agents.map((agent) => [agent.id, agent.providerId]));
  const subagents = Object.values(state.subagents)
    .filter((subagent) => subagent.runId === run.id)
    .sort((left, right) => left.updatedAt.localeCompare(right.updatedAt))
    .map((subagent) => ({
      runId: subagent.runId,
      id: subagent.id,
      title: subagent.title,
      agentId: subagent.agentId,
      role: subagent.role,
      providerId: subagent.providerId ?? providerByRole.get(subagent.agentId) ?? "unknown",
      status: subagent.status,
      summary: subagent.summary,
      updatedAt: subagent.updatedAt,
    }));
  const evidenceCount = (state.evidenceByRun[run.id] ?? []).length;
  const plan = run.planId === undefined ? undefined : state.plans[run.planId];
  // The conversation that asked for this run travels on the trigger, so a
  // message sent from this task record reaches that task's context.
  // 请求该 Run 的对话保存在 Trigger 上，从本任务记录发送的消息因此进入该任务的上下文。
  const triggerPayload = asRecord(asRecord(trigger?.payload).payload);
  // A missing conversation is only "the main conversation" when the Main Agent
  // dispatched the run and omitted the id (legacy rows). A scheduled, repair or
  // desktop request has no conversation; defaulting it to the main one sent a
  // follow-up into the wrong thread.
  // 只有 Main Agent 派发且省略了 id 的 Run（旧记录）才把缺省值当主对话。定时、修复或桌面
  // 请求没有对话；把它们默认成主对话，会把追问送进错误的线程。
  const conversationId = typeof triggerPayload.conversationId === "string" && triggerPayload.conversationId.length > 0
    ? triggerPayload.conversationId
    : triggerPayload.source === "main-agent"
      ? MAIN_AGENT_DEFAULT_CONVERSATION_ID
      : undefined;
  // Only a run the Main Agent proposed has a dispatcher to show. A task created
  // by a desktop request has no Main Agent conversation.
  // 只有 Main Agent 提案的 Run 才有可显示的派发者。桌面请求创建的任务没有 Main Agent 对话。
  const dispatchedBy = triggerPayload.source === "main-agent" ? conversationId : undefined;
  const activeStep = run.activeStepId === undefined ? undefined : plan?.steps.find((step) => step.id === run.activeStepId);
  const approvalReason = run.activeStepId === undefined ? undefined : approvalReasonFor(events, run.id, run.activeStepId);
  const approvals = run.status === "waiting_approval" && run.activeStepId !== undefined
    ? [{
        runId: run.id,
        stepId: run.activeStepId,
        ...(activeStep === undefined ? {} : { title: displayPlanStepTitle(activeStep.title) }),
        description: activeStep?.risk === "external_side_effect" || activeStep?.risk === "irreversible"
          ? "这一步会影响外部系统；确认后才会继续。"
          : "下一步需要你的确认才会继续。",
        scopes: activeStep?.scopes ?? [],
        ...(approvalReason === undefined ? {} : { reason: approvalReason }),
      }]
    : [];
  const resultByRun = runResultByRun(events);
  // A task record owns its own review: the criteria, the worker's answer, and
  // the accept/reject pair. The main conversation no longer carries these.
  // 任务记录拥有自己的复核：标准、Worker 的回答与接受/拒绝按钮。主对话不再承载它们。
  const verification = state.verificationByRun[run.id];
  const reviews = run.status === "waiting_review" && verification !== undefined
    ? [{
        runId: run.id,
        title: plainText(titleFor(run, tasks)).slice(0, 90),
        verification,
        ...(resultByRun[run.id] === undefined ? {} : { result: resultByRun[run.id]!.summary }),
      }]
    : undefined;
  const runEvents = events.filter((event) => event.runId === run.id);
  const recalledMemories = runEvents
    .filter((event) => event.type === "memory.recalled")
    .flatMap((event) => {
      const payload = asRecord(event.payload);
      const memories = Array.isArray(payload.memories) ? payload.memories : [];
      return memories.map((memory) => asRecord(memory)).filter((memory) => typeof memory.summary === "string").map((memory) => ({
        id: String(memory.id ?? ""),
        summary: String(memory.summary),
        score: typeof memory.score === "number" ? memory.score : 0,
        matchedTerms: Array.isArray(memory.matchedTerms) ? memory.matchedTerms.filter((term): term is string => typeof term === "string") : [],
      }));
    });

  const evidence = (state.evidenceByRun[run.id] ?? []).map((item) => ({
    id: item.id,
    kind: item.kind,
    summary: item.summary,
    ...(item.locator === undefined ? {} : { locator: item.locator }),
    ...(item.workOrderId === undefined ? {} : { workOrderId: item.workOrderId }),
    createdAt: item.createdAt,
  }));
  // A task record lists only the files its own run produced; the scope also
  // names that run so the card title matches the task record header.
  // 任务记录只列出它自己 Run 产出的文件；作用域同时带上该 Run，使卡片标题与任务记录标题一致。
  const deliverables = await sessionDeliverables({
    events,
    workspacePath,
    runIds: new Set([run.id]),
    runTitles: new Map([[run.id, titleFor(run, tasks)]]),
    ...(conversationId === undefined ? {} : { conversationByRun: new Map([[run.id, conversationId]]) }),
  });
  return {
    ...toSessionSummary(run, tasks, describeRunFailure(run, runEvents).reason),
    fileChanges: changeCards(dataDirectory, [run], item => titleFor(item, tasks)),
    deliverables,
    ...(conversationId === undefined ? {} : { conversationId, parentId: conversationId }),
    ...(dispatchedBy === undefined ? {} : { dispatchedBy }),
    query,
    evidenceCount,
    plan: plan === undefined
      ? undefined
      : {
        summary: displayPlanSummary(plan.summary),
        steps: plan.steps.map((step) => ({
          id: step.id,
          title: displayPlanStepTitle(step.title),
          risk: step.risk,
          ...(step.agentId === undefined ? {} : { agentId: step.agentId }),
          delegated: step.subagents !== undefined,
        })),
      },
    subagents,
    approvals,
    ...(reviews === undefined ? {} : { reviews }),
    ...(state.verificationByRun[run.id] === undefined ? {} : { verification: state.verificationByRun[run.id] }),
    messages: buildConversation(run, query, subagents.length, evidenceCount, runEvents, recalledMemories.length),
    recalledMemories,
    evidence,
    activity: runEvents.slice(-16).reverse().map(toTimelineItem),
    trace: runEvents.map(toTraceItem),
  };
}

/** How many deliverables one session card carries; the workbench holds the full page. 单张会话卡片携带的成果上限；完整分页在工作台。 */
const SESSION_DELIVERABLE_LIMIT = 100;

/**
 * Deliverables for one session card, scoped to the runs that belong to the
 * conversation or task record. The list projection never carries an absolute
 * path, and a lookup failure yields an empty list so the session still loads.
 *
 * 单张会话卡片的成果，限定于属于该对话或任务记录的 Run。列表投影从不携带绝对路径；
 * 读取失败时返回空列表，会话仍可加载。
 */
async function sessionDeliverables(scope: {
  events: readonly JournalEvent[];
  workspacePath?: string;
  runIds: ReadonlySet<string>;
  runTitles: ReadonlyMap<string, string>;
  conversationByRun?: ReadonlyMap<string, string>;
}): Promise<PublicDeliverable[]> {
  const workspaceRoot = scope.workspacePath?.trim();
  if (workspaceRoot === undefined || workspaceRoot.length === 0 || scope.runIds.size === 0) return [];
  try {
    const page = await buildDeliverablePage(scope.events, {
      workspaceRoot,
      runIds: scope.runIds,
      runTitles: scope.runTitles,
      ...(scope.conversationByRun === undefined ? {} : { conversationByRun: scope.conversationByRun }),
      limit: SESSION_DELIVERABLE_LIMIT,
    });
    return page.items;
  } catch {
    return [];
  }
}

const WORKBENCH_COMMAND_LIMIT = 50;
const WORKBENCH_RECENT_COMMAND_LIMIT = 20;
const WORKBENCH_NAME_LIMIT = 80;
const WORKBENCH_COMMAND_TEXT_LIMIT = 300;
const WORKBENCH_SUMMARY_LIMIT = 240;
const WORKBENCH_COMMAND_TOOLS = new Set(["run_command", "run_tests", "exec_command"]);

interface WorkbenchCommandEntry {
  name: string;
  command: string;
  cwd?: string;
}

interface WorkbenchRecentCommand {
  runId: string;
  tool: string;
  summary: string;
  status: string;
  at: string;
  durationMs?: number;
}

function clipWorkbenchText(value: string, limit: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= limit) return trimmed;
  return `${trimmed.slice(0, Math.max(1, limit - 1))}…`;
}

function isWorkbenchCommandTool(tool: string): boolean {
  const base = tool.trim().split(/__|\./).filter((part) => part.length > 0).pop() ?? "";
  return WORKBENCH_COMMAND_TOOLS.has(base);
}

function readWorkbenchCommandAllowlist(
  dataDirectory: string,
  workspacePath: string,
): { available: boolean; reason: string; commands: WorkbenchCommandEntry[] } {
  const load = loadAgentExecConfig(agentExecConfigPath(dataDirectory));
  if (load.config === undefined) {
    const missing = load.errors.some((error) => error.includes("ENOENT"));
    return {
      available: false,
      reason: missing
        ? "No agent-exec command allowlist is configured for this workspace."
        : "The agent-exec command allowlist could not be read.",
      commands: [],
    };
  }
  const config = load.config;
  if (canonicalPath(config.workspace, homedir()) !== canonicalPath(workspacePath, homedir())) {
    return {
      available: false,
      reason: "The agent-exec command allowlist belongs to another workspace.",
      commands: [],
    };
  }
  const commands = config.commands.slice(0, WORKBENCH_COMMAND_LIMIT).map((entry): WorkbenchCommandEntry => ({
    name: clipWorkbenchText(entry.name, WORKBENCH_NAME_LIMIT),
    command: clipWorkbenchText(entry.argv.join(" "), WORKBENCH_COMMAND_TEXT_LIMIT),
    cwd: clipWorkbenchText(config.workspace, WORKBENCH_COMMAND_TEXT_LIMIT),
  }));
  return { available: true, reason: "", commands };
}

function summarizeWorkbenchCommands(events: readonly JournalEvent[]): WorkbenchRecentCommand[] {
  const workspaceRunIds = new Set<string>();
  for (const event of events) {
    if (event.type === "run.created" && typeof event.runId === "string" && event.runId.length > 0) {
      workspaceRunIds.add(event.runId);
    }
  }
  const entries = new Map<string, { command: WorkbenchRecentCommand; order: number }>();
  for (const event of events) {
    if (event.type !== "agent.tool_started" && event.type !== "agent.tool_completed") continue;
    if (event.runId === undefined || !workspaceRunIds.has(event.runId)) continue;
    const payload = asRecord(event.payload);
    const tool = typeof payload.tool === "string" ? payload.tool.trim() : "";
    if (tool.length === 0 || !isWorkbenchCommandTool(tool)) continue;
    const toolCallId = typeof payload.toolCallId === "string" && payload.toolCallId.length > 0
      ? payload.toolCallId
      : `${tool}-${entries.size}`;
    const key = `${event.runId}::${toolCallId}`;
    const existing = entries.get(key);
    if (event.type === "agent.tool_started") {
      const summary = typeof payload.inputSummary === "string"
        ? clipWorkbenchText(payload.inputSummary, WORKBENCH_SUMMARY_LIMIT)
        : existing?.command.summary ?? "";
      entries.set(key, {
        command: {
          runId: event.runId,
          tool,
          summary,
          status: existing?.command.status ?? "running",
          at: existing?.command.at ?? event.occurredAt,
        },
        order: event.sequence,
      });
      continue;
    }
    const durationMs = typeof payload.durationMs === "number" && Number.isFinite(payload.durationMs) && payload.durationMs >= 0
      ? Math.trunc(payload.durationMs)
      : existing?.command.durationMs;
    entries.set(key, {
      command: {
        runId: event.runId,
        tool,
        summary: existing?.command.summary ?? (typeof payload.inputSummary === "string" ? clipWorkbenchText(payload.inputSummary, WORKBENCH_SUMMARY_LIMIT) : ""),
        status: payload.isError === true ? "failed" : "completed",
        at: existing?.command.at ?? event.occurredAt,
        ...(durationMs === undefined ? {} : { durationMs }),
      },
      order: event.sequence,
    });
  }
  return [...entries.values()]
    .sort((left, right) => right.order - left.order)
    .slice(0, WORKBENCH_RECENT_COMMAND_LIMIT)
    .map((entry) => entry.command);
}

async function loadRuntimeView(dataDirectory: string) {
  // Read through the same seam the writers use: hardcoding JSONL here would
  // silently show an empty history whenever the owner enables SQLite.
  // 通过写入端使用的同一 seam 读取：在此写死 JSONL 会导致所有者启用 SQLite 后
  // 界面悄悄显示空历史。
  const journal = createJournalStore(dataDirectory);
  try {
    const events = await journal.list();
    const state = replay(events);
    const tasks = state.tasks;
    const runs = Object.values(state.runs).sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
    return { events, state, tasks, runs };
  } finally {
    // This runs per request; an unclosed SQLite handle would accumulate one
    // open file per page view. 每个请求都会走到这里；不关闭的 SQLite 句柄会随着每次
    // 页面访问不断累积。
    (journal as { close?: () => void }).close?.();
  }
}

function toSessionSummary(run: Run, tasks: Record<string, Task>, failureReason?: string): SessionSummary {
  return {
    id: run.id,
    title: plainText(titleFor(run, tasks)).slice(0, 90),
    status: run.status,
    updatedAt: run.updatedAt,
    preview: plainText(previewForStatus(run.status, failureReason ?? run.failureReason)).slice(0, 120),
  };
}

function buildConversation(
  run: Run,
  query: string,
  subagentCount: number,
  evidenceCount: number,
  events: JournalEvent[],
  recalledMemoryCount: number,
): ConversationMessage[] {
  const messages: ConversationMessage[] = [{ id: `user-${run.id}`, role: "person", text: query, occurredAt: run.createdAt }];
  const plan = events.find((event) => event.type === "plan.created");
  if (plan !== undefined) {
    messages.push({
      id: `plan-${run.id}`,
      role: "clone",
      text: subagentCount > 0
        ? `我已把这件事拆成 ${subagentCount} 个可追踪的子任务，并会在每一步保留证据。`
        : "我已准备好一份有边界的执行计划，并会在关键动作前检查权限。",
      occurredAt: plan.occurredAt,
    });
  }

  if (recalledMemoryCount > 0) {
    messages.push({
      id: `memory-${run.id}`,
      role: "clone",
      text: `I used ${recalledMemoryCount} active local memory item${recalledMemoryCount === 1 ? "" : "s"} as context for this work.`,
      occurredAt: plan?.occurredAt ?? run.createdAt,
    });
  }

  // The step's own answer is what the owner is being asked to accept. It was
  // durable for a subagent but dropped for a single-agent step; both now reach
  // the record, before the status line that asks for a decision.
  // 步骤自己的回答正是所有者被要求接受的东西。subagent 的回答是持久的，单 Agent 步骤的回答
  // 却被丢掉；现在两者都进入记录，并排在请求你决定的那条消息之前。
  const result = runResultByRun(events)[run.id];
  if (result !== undefined && (run.status === "waiting_review" || run.status === "completed")) {
    messages.push({
      id: `result-${run.id}`,
      role: "clone",
      text: result.summary,
      occurredAt: result.occurredAt,
    });
  }

  if (run.status === "waiting_approval") {
    messages.push({
      id: `approval-${run.id}`,
      role: "clone",
      text: "准备工作已经完成。下一步会影响外部系统，我需要你确认后才会继续。",
      occurredAt: run.updatedAt,
      tone: "approval",
    });
  } else if (run.status === "waiting_review") {
    messages.push({
      id: `review-${run.id}`,
      role: "clone",
      text: "工作已执行，但部分验收标准无法自动验证。请检查证据后决定是否接受。",
      occurredAt: run.updatedAt,
      tone: "approval",
    });
  } else if (run.status === "completed") {
    const review = [...events].reverse().find((event) => event.type === "verification.completed");
    const reviewedByOwner = asRecord(review?.payload).reviewedBy === "owner";
    messages.push({
      id: `complete-${run.id}`,
      role: "clone",
      text: `${reviewedByOwner ? "你已核验并接受结果" : "已完成自动验证"}${evidenceCount > 0 ? `，附有 ${evidenceCount} 条证据` : ""}。你可以在下方查看执行记录。`,
      occurredAt: run.updatedAt,
      tone: "success",
    });
  } else if (run.status === "failed" || run.status === "cancelled") {
    const failure = describeRunFailure(run, events);
    messages.push({
      id: `blocked-${run.id}`,
      role: "clone",
      text: failure.message,
      occurredAt: run.updatedAt,
      tone: "warning",
    });
  } else {
    messages.push({
      id: `progress-${run.id}`,
      role: "clone",
      text: "我正在按计划推进，并持续检查权限、证据和可恢复性。",
      occurredAt: run.updatedAt,
    });
  }
  return messages;
}

function previewForStatus(status: Run["status"], failureReason?: string): string {
  if (status === "waiting_approval") return "等待你的确认";
  if (status === "waiting_review") return "等待你核验结果";
  if (status === "completed") return "已完成并验证";
  if (status === "cancelled") return "已暂停，可以继续";
  if (status === "failed") {
    const display = describeFailureForOwner(failureReason);
    if (display.cancelled) return `${display.summary}${display.guidance}`;
    const detail = failureDetailForOwner(failureReason);
    return detail.length > 0 ? detail.slice(0, 90) : "需要处理：没有记录到失败原因";
  }
  return "正在推进";
}

/**
 * Turn a stored failure into something the owner can act on. Older journals
 * only recorded `failed`, so when no reason exists we infer the worker from
 * the dispatch event and give an explicit next step instead of a dead end.
 *
 * 把已保存的失败转换成所有者可以行动的信息。旧 Journal 只记录 `failed`；
 * 没有原因时从派发事件推断 Worker，并给出明确下一步，而不是死胡同。
 */
function describeRunFailure(run: Run, events: JournalEvent[]): { reason?: string; message: string } {
  if (run.status !== "failed" && run.status !== "cancelled") {
    return { message: "这条工作已结束。" };
  }
  if (run.status === "cancelled") {
    const reason = run.failureReason?.trim();
    if (reason === undefined || reason.length === 0) {
      return {
        message: "这次先停在这里。想继续时，直接说“继续”就好。",
      };
    }
    const display = describeFailureForOwner(reason);
    if (display.cancelled) {
      return {
        reason: display.summary,
        message: `${display.summary}${display.guidance}`,
      };
    }
    return {
      reason,
      message: `这条工作已取消。原因：${reason}`,
    };
  }

  const failedEvent = [...events].reverse().find((event) => event.type === "execution.failed");
  const failedPayload = asRecord(failedEvent?.payload);
  const report = asRecord(failedPayload.report);
  const recorded = run.failureReason?.trim()
    || (typeof failedPayload.message === "string" ? failedPayload.message.trim() : "")
    || (typeof report.detail === "string" ? report.detail.trim() : "");
  const startedEvent = [...events].reverse().find((event) => event.type === "execution.started");
  const providerId = typeof report.providerId === "string"
    ? report.providerId
    : typeof asRecord(startedEvent?.payload).providerId === "string"
      ? String(asRecord(startedEvent?.payload).providerId)
      : undefined;
  const category = typeof report.category === "string" ? report.category : "";

  if (recorded.length > 0) {
    const display = describeFailureForOwner(recorded, {
      ...(category.length === 0 ? {} : { category }),
      ...(providerId === undefined ? {} : { providerId }),
    });
    return {
      reason: display.summary,
      message: display.cancelled
        ? `${display.summary}${display.guidance}`
        : `这条工作没有完成。原因：${display.summary}\n\n下一步：${display.guidance}`,
    };
  }

  const providerHint = providerId === undefined
    ? "旧版本没有记录具体失败原因。"
    : `旧版本没有记录具体失败原因；最后一次派发使用的是 ${providerId} Worker。`;
  const display = describeFailureForOwner(undefined, providerId === undefined ? {} : { providerId });
  return { reason: display.summary, message: `${providerHint}\n\n下一步：${display.guidance}` };
}

function compactRun(run: Run, tasks: Record<string, Task>): { runId: string; title: string; status: string; updatedAt: string } {
  return { runId: run.id, title: titleFor(run, tasks), status: run.status, updatedAt: run.updatedAt };
}

function titleFor(run: Run, tasks: Record<string, Task>): string {
  return tasks[run.taskId]?.title ?? "Unnamed work";
}

export interface MainConversationApproval {
  runId: string;
  stepId: string;
  title: string;
  description: string;
  scopes: Scope[];
  /** The Kernel refusal and the AI judge's reason, when recorded. Kernel 拒绝与 AI 裁判理由（有记录时）。 */
  reason?: string;
}

type ApprovalRun = Pick<Run, "id" | "status" | "activeStepId" | "taskId">;

/**
 * The Kernel refusal and the judge's reason behind one pending approval. The
 * owner cannot judge a scope they cannot see; both strings are bounded journal
 * content, not model-authored labels.
 * 一次待审批背后的 Kernel 拒绝与裁判理由。所有者无法判断看不见的 Scope；两段文本都是有界
 * 的 Journal 内容，不是模型自拟的标签。
 */
function approvalReasonFor(events: readonly JournalEvent[], runId: string, stepId: string): string | undefined {
  const decided = [...events].reverse().find((event) => event.type === "policy.decided"
    && event.runId === runId
    && asRecord(event.payload).stepId === stepId);
  const refusal = asRecord(asRecord(decided?.payload).decision).reason;
  const requested = [...events].reverse().find((event) => event.type === "approval.requested"
    && event.runId === runId
    && asRecord(event.payload).stepId === stepId);
  const judged = asRecord(requested?.payload).judgeReason;
  const parts = [
    typeof refusal === "string" && refusal.length > 0 ? refusal : undefined,
    typeof judged === "string" && judged.length > 0 ? `AI 裁判：${judged}` : undefined,
  ].filter((part): part is string => part !== undefined);
  return parts.length === 0 ? undefined : parts.join(" · ").slice(0, 900);
}

/**
 * Every waiting run that needs the owner, keyed by the run id the decision must
 * be posted to. The main conversation and the dashboard share this function so
 * their counts can never disagree.
 * 所有需要所有者决定的等待中 Run，带提交决定所需的 Run id。主对话与仪表盘共用此函数，
 * 两处数量因此不会分歧。
 */
export function mainConversationApprovals(
  runs: ReadonlyArray<ApprovalRun>,
  tasks: Record<string, Pick<Task, "title">>,
  details?: ReadonlyMap<string, { scopes: Scope[]; reason?: string }>,
): MainConversationApproval[] {
  return runs
    .filter((run) => run.status === "waiting_approval" && run.activeStepId !== undefined)
    .map((run) => {
      const detail = details?.get(run.id);
      return {
        runId: run.id,
        stepId: run.activeStepId!,
        title: tasks[run.taskId]?.title ?? "Unnamed work",
        description: "The next step needs your approval before it can continue.",
        ...(detail === undefined ? { scopes: [] } : { scopes: detail.scopes }),
        ...(detail?.reason === undefined ? {} : { reason: detail.reason }),
      };
    });
}

export interface MainConversationReview {
  runId: string;
  title: string;
  verification: VerificationResult;
  /** What the worker concluded, when the run recorded it. 当 Run 记录时，Worker 得出的结论。 */
  result?: string;
}

/**
 * Waiting reviews joined to the verification that asks for them, so the main
 * conversation can show criteria and accept/reject the same way a task record
 * does. The worker's own answer travels with the criteria: a decision without
 * the result is a decision about nothing.
 * 等待复核的 Run 与其验证结果连在一起，使主对话能像任务记录一样显示标准并接受/拒绝。
 * Worker 自己的回答随标准一起出现：没有结果的复核，是对空白的决定。
 */
export function mainConversationReviews(
  runs: ReadonlyArray<ApprovalRun>,
  tasks: Record<string, Pick<Task, "title">>,
  verificationByRun: Record<string, VerificationResult>,
  resultByRun: Record<string, { summary: string }> = {},
): MainConversationReview[] {
  return runs.flatMap((run) => {
    if (run.status !== "waiting_review") return [];
    const verification = verificationByRun[run.id];
    if (verification === undefined) return [];
    const result = resultByRun[run.id];
    return [{
      runId: run.id,
      title: tasks[run.taskId]?.title ?? "Unnamed work",
      verification,
      ...(result === undefined ? {} : { result: result.summary }),
    }];
  });
}

/**
 * The last durable answer per run. A single-agent step journals
 * `execution.completed`; a subagent run journals one `subagent.completed` per
 * work order, joined here when no step-level answer exists.
 * 每个 Run 最后一条持久回答。单 Agent 步骤写 `execution.completed`；subagent Run 为每个
 * 工作单写一条 `subagent.completed`，在没有步骤级回答时在此合并。
 */
export function runResultByRun(
  events: ReadonlyArray<JournalEvent>,
): Record<string, { summary: string; occurredAt: string }> {
  const results: Record<string, { summary: string; occurredAt: string }> = {};
  const subagentSummaries = new Map<string, { summaries: string[]; occurredAt: string }>();
  for (const event of events) {
    if (event.runId === undefined) continue;
    const summary = asRecord(event.payload).summary;
    if (typeof summary !== "string" || summary.trim().length === 0) continue;
    if (event.type === "execution.completed") {
      results[event.runId] = { summary, occurredAt: event.occurredAt };
    } else if (event.type === "subagent.completed") {
      const existing = subagentSummaries.get(event.runId);
      subagentSummaries.set(event.runId, {
        summaries: [...(existing?.summaries ?? []), summary],
        occurredAt: event.occurredAt,
      });
    }
  }
  for (const [runId, entry] of subagentSummaries) {
    if (results[runId] !== undefined) continue;
    results[runId] = { summary: entry.summaries.slice(0, 3).join("\n\n"), occurredAt: entry.occurredAt };
  }
  return results;
}

function displayPlanSummary(summary: string): string {
  return summary === "Prepare with parallel child agents, review their evidence, then wait before an external action."
    ? "旧版演示会先在本地准备，再在外部动作前等待你的确认。"
    : summary;
}

function displayPlanStepTitle(title: string): string {
  const legacyTitles: Record<string, string> = {
    "Prepare the work safely": "在本地准备结果",
    "Perform the external action": "执行外部操作",
  };
  return legacyTitles[title] ?? title;
}

function toScheduleView(schedule: LocalSchedule): ScheduleView {
  return {
    id: schedule.id,
    query: schedule.query,
    kind: schedule.kind,
    time: schedule.time,
    weekdays: schedule.weekdays,
    dayOfMonth: schedule.dayOfMonth,
    month: schedule.month,
    cron: schedule.cron,
    intervalMinutes: schedule.intervalMinutes,
    description: describeSchedule(schedule),
    enabled: schedule.enabled,
    lastRunKey: schedule.lastRunKey,
  };
}

function isScheduleKind(value: unknown): value is ScheduleKind {
  return value === "daily" || value === "weekly" || value === "monthly" || value === "yearly" || value === "cron" || value === "interval";
}

function isMemoryType(value: unknown): value is MemoryType {
  return value === "fact" || value === "preference" || value === "procedure" || value === "decision" || value === "commitment";
}

function isSensitivity(value: unknown): value is MemorySensitivity {
  return value === "public" || value === "private" || value === "secret";
}

function isConfidence(value: unknown): value is MemoryCandidate["confidence"] {
  return value === "low" || value === "medium" || value === "high";
}

/**
 * What the Main Agent's context looks like right now.
 *
 * The number worth showing is entriesOutOfContext: how much of the
 * conversation the model can no longer see but that is still on disk. Every
 * other figure here is scale; that one is the gap search_history closes.
 *
 * Main Agent 当前上下文的样子。
 *
 * 真正值得展示的数字是 entriesOutOfContext：对话中模型已经看不到、但仍在磁盘上的
 * 那部分有多少。这里其他数字都只是规模；只有这一个，是 search_history 所要弥合的缺口。
 */
async function buildContextView(dataDirectory: string) {
  const [history, conversations, current] = await Promise.all([
    describeHistory(dataDirectory),
    listOwnerConversations(dataDirectory),
    readCurrentSessionPointer(mainAgentSessionDirectory(dataDirectory)),
  ]);
  const active = current ?? conversations[0]?.path;
  return {
    ...history,
    directory: mainAgentSessionDirectory(dataDirectory),
    ...(active === undefined ? {} : { activeSession: active }),
    conversations: conversations.map((row) => ({
      path: row.path,
      messages: row.messages,
      preview: row.preview,
      updatedAt: new Date(row.mtimeMs).toISOString(),
      active: row.path === active,
    })),
  };
}

function toTraceItem(event: JournalEvent): TraceItem {
  return { ...toTimelineItem(event), sequence: event.sequence, type: event.type };
}

function toTimelineItem(event: JournalEvent): { label: string; detail: string; occurredAt: string } {
  const payload = asRecord(event.payload);
  const labels: Partial<Record<JournalEvent["type"], string>> = {
    "trigger.received": "收到请求",
    "task.created": "创建任务",
    "run.created": "创建任务运行",
    "run.status_changed": "更新任务状态",
    "plan.created": "生成执行计划",
    "policy.decided": "检查执行权限",
    "approval.granted": "记录你的确认",
    "execution.started": "开始执行步骤",
    "execution.failed": "执行失败",
    "execution.progress": "执行进度",
    "execution.completed": "完成步骤",
    "subagent.dispatched": "派发子 Agent",
    "subagent.resumed": "恢复子 Agent",
    "subagent.session_started": "子 Agent 会话开始",
    "subagent.progress": "子 Agent 进度",
    "subagent.completed": "子 Agent 返回证据",
    "subagent.failed": "子 Agent 失败",
    "subagent.cancelled": "子 Agent 已取消",
    "subagent.verified": "校验子 Agent 证据",
    "dispatch.decided": "选择执行者",
    "dispatch.blocked": "派发被拒绝",
    "agent.installed": "安装 Worker",
    "agent.install_failed": "Worker 安装失败",
    "agent.message_delta": "Agent 输出文字",
    "agent.tool_started": "Agent 调用工具",
    "agent.tool_completed": "Agent 结束工具",
    "evidence.recorded": "记录证据",
    "workspace.isolation.applied": "隔离工作落盘",
    "workspace.agent_created": "创建独立工作区",
    "verification.completed": "记录验证结果",
    "memory.candidate.requested": "排队记忆复核",
    "memory.candidate.proposed": "提出记忆候选",
    "memory.recalled": "召回本地记忆",
    "usage.recorded": "记录用量",
    "main_agent.prompt_snapshot": "记录提示词快照",
    "main_agent.turn_started": "主 Agent 回合开始",
    "main_agent.turn_completed": "主 Agent 回合结束",
    "audit.labeled": "人工判定",
    "authority.changed": "修改权限",
    "recommendation.applied": "应用评审改动",
    "approval.requested": "请求审批",
    "selfcheck.completed": "自检回路一轮",
  };
  return { label: labels[event.type] ?? event.type, detail: detailFor(event.type, payload), occurredAt: event.occurredAt };
}

function detailFor(type: JournalEvent["type"], payload: Record<string, unknown>): string {
  if (type === "run.status_changed" && typeof payload.status === "string") {
    const statusLabel: Record<string, string> = {
      created: "已创建", planning: "规划中", queued: "排队中", running: "运行中", waiting_approval: "等待你审批",
      verifying: "验证中", waiting_review: "等待你复核", completed: "已完成", failed: "失败", cancelled: "已取消",
    };
    const reason = typeof payload.reason === "string" ? `：${payload.reason}` : "";
    return `${statusLabel[payload.status] ?? payload.status}${payload.activeStepId ? ` · 步骤 ${String(payload.activeStepId)}` : ""}${reason}`;
  }
  if (type === "plan.created") {
    const steps = Array.isArray(payload.steps) ? payload.steps as Array<Record<string, unknown>> : [];
    const titles = steps.map((step) => String(step.title ?? step.id ?? "步骤")).slice(0, 4);
    return `${steps.length} 个步骤：${titles.join(" → ")}${steps.length > 4 ? " …" : ""}`;
  }
  if (type === "execution.started") {
    return `${String(payload.providerId ?? "worker")} 执行步骤 ${String(payload.stepId ?? "")}${Array.isArray(payload.authorizedEvidenceKinds) ? ` · 可记录 ${payload.authorizedEvidenceKinds.join("/")}` : ""}`;
  }
  if (type === "evidence.recorded") {
    return `${String(payload.kind ?? "证据")}${payload.locator ? ` · ${String(payload.locator)}` : ""}${payload.summary ? ` — ${String(payload.summary).slice(0, 120)}` : ""}`;
  }
  if (type === "subagent.dispatched") {
    return `${String(payload.providerId ?? "worker")} 承接 ${String(payload.workOrderId ?? "子任务")}`;
  }
  if (type === "subagent.failed" && typeof payload.message === "string") {
    const report = asRecord(payload.report);
    return `${payload.message}${typeof report.category === "string" ? `（${report.category}）` : ""}`;
  }
  if (type === "recommendation.applied") {
    const from = payload.from === null || payload.from === undefined ? "默认" : String(payload.from);
    const to = payload.to === null || payload.to === undefined ? "默认" : String(payload.to);
    return `${payload.reverted === true ? "撤销" : "应用"} ${String(payload.kind ?? "")}${payload.target === undefined ? "" : ` · ${String(payload.target)}`}：${from} → ${to}`;
  }
  if (type === "trigger.received" && typeof payload.summary === "string") {
    return payload.summary.slice(0, 160);
  }
  if (type === "execution.failed") {
    const message = typeof payload.message === "string" ? payload.message : "Execution stopped without a reason.";
    const report = asRecord(payload.report);
    const category = typeof report.category === "string" ? `（${report.category}）` : "";
    return `${message}${category}`;
  }
  if (type === "execution.completed" && typeof payload.summary === "string") {
    return payload.summary.slice(0, 160);
  }
  if ((type === "execution.progress" || type === "subagent.progress") && typeof payload.message === "string") {
    return payload.message;
  }
  if (type === "subagent.resumed") {
    return `Attempt ${String(payload.attempt ?? "?")} resumed for ${String(payload.workOrderId ?? "a work order")}.`;
  }
  if (type === "subagent.session_started" && typeof payload.sessionId === "string") {
    return `Session ${payload.sessionId} started.`;
  }
  if (type === "subagent.verified" && typeof payload.summary === "string") {
    return payload.summary;
  }
  if (type === "agent.message_delta" && typeof payload.text === "string") {
    return payload.text;
  }
  if ((type === "agent.tool_started" || type === "agent.tool_completed") && typeof payload.tool === "string") {
    return String(payload.tool);
  }
  if (type === "policy.decided") {
    const decision = asRecord(payload.decision);
    const reason = typeof decision.reason === "string" ? `：${decision.reason}` : "";
    return decision.outcome === "approval_required"
      ? `这一步会影响外部系统，需要你确认${reason}`
      : decision.outcome === "allowed"
        ? `本地的可逆步骤，允许继续${reason}`
        : `当前策略不允许这一步${reason}`;
  }
  if (type === "verification.completed") {
    const summary = typeof payload.summary === "string" ? `：${payload.summary}` : "";
    return payload.passed === true ? `验证通过${summary}` : payload.needsReview === true ? `需要你复核${summary}` : `验证未通过${summary}`;
  }
  if (type === "workspace.isolation.applied") {
    const copied = Array.isArray(payload.copied) ? payload.copied : [];
    return `隔离工作结束：${copied.length} 个文件回到工作区${payload.kept === true ? "，沙箱保留供检查" : ""}`;
  }
  if (type === "workspace.agent_created") {
    const workspacePath = typeof payload.workspacePath === "string" ? payload.workspacePath : "";
    const branch = typeof payload.branch === "string" ? `（分支 ${payload.branch}）` : "";
    return `创建独立工作区 ${workspacePath}${branch}`;
  }
  if (type === "memory.recalled") {
    const memories = Array.isArray(payload.memories) ? payload.memories : [];
    const titles = memories.map((memory) => String(asRecord(memory).summary ?? "")).filter((text) => text.length > 0);
    return `用到 ${memories.length} 条记忆${titles.length > 0 ? `：${titles.slice(0, 3).map((text) => `「${text.slice(0, 40)}」`).join(" ")}` : ""}`;
  }
  if (type === "run.created") {
    return `运行 ${String(payload.id ?? "").slice(0, 8)} 已创建${payload.taskId === undefined ? "" : `（任务 ${String(payload.taskId).slice(0, 8)}）`}`;
  }
  if (type === "task.created") {
    return `任务「${String(payload.title ?? "未命名")}」：${String(payload.objective ?? "").slice(0, 120)}`;
  }
  if (type === "dispatch.decided") {
    const sourceLabels: Record<string, string> = {
      explicit: "你明确指定",
      rule: "能力与优先级规则",
      memory: "过去的结果",
      description: "Worker 自述",
    };
    const source = typeof payload.source === "string" ? payload.source : "rule";
    const worker = typeof payload.selectedAgentId === "string" ? payload.selectedAgentId : "?";
    const reason = typeof payload.reason === "string" ? payload.reason : "";
    return `选中 ${worker}（依据：${sourceLabels[source] ?? source}）${reason ? `。${reason}` : ""}`;
  }
  if (type === "dispatch.blocked") {
    const code = typeof payload.code === "string" ? payload.code : "";
    const reason = typeof payload.reason === "string" ? payload.reason : "";
    return `没有 Worker 能执行这一步（${code}）。${reason}`;
  }
  if (type === "agent.installed") {
    return `已安装 ${String(payload.agentId ?? "Worker")}${typeof payload.version === "string" ? `（${payload.version}）` : ""}`;
  }
  if (type === "agent.install_failed") {
    return `安装 ${String(payload.agentId ?? "Worker")} 失败：${String(payload.message ?? "")}`;
  }
  if (type === "main_agent.turn_started") {
    const input = typeof payload.input === "string" ? payload.input.slice(0, 120) : "";
    const model = typeof payload.modelId === "string" ? ` · ${payload.modelId}` : "";
    return `${input}${model}`;
  }
  if (type === "main_agent.turn_completed") {
    const status = typeof payload.status === "string" ? payload.status : "";
    const tools = Array.isArray(payload.toolCalls) ? payload.toolCalls.length : 0;
    const reply = typeof payload.reply === "string" ? payload.reply.slice(0, 100) : "";
    return `${status} · ${tools} 个工具${reply ? ` · ${reply}` : ""}`;
  }
  if (type === "main_agent.prompt_snapshot") {
    const model = typeof payload.modelId === "string" ? payload.modelId : "默认模型";
    const effort = typeof payload.effort === "string" ? ` · 强度 ${payload.effort}` : "";
    const tools = Array.isArray(payload.toolNames) ? payload.toolNames.length : 0;
    const hash = typeof payload.promptHash === "string" ? payload.promptHash.slice(0, 8) : "?";
    return `${model}${effort} · ${tools} 个工具 · 提示词 ${hash}`;
  }
  if (typeof payload.summary === "string") {
    return payload.summary;
  }
  if (typeof payload.title === "string") {
    return payload.title;
  }
  return "已记入本地 Journal。";
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

/**
 * Candidates are no longer synced into any recall source.
 *
 * A mined candidate is a proposal. Copying it into an active memory store made
 * it reachable by the next task's recall before the owner ever saw it — the
 * exact memory pollution the governance layer exists to prevent. Candidates now
 * stay in the journal until the owner promotes them through MemoryGovernance.
 *
 * 候选不再被同步进任何召回来源。
 *
 * 提炼出的候选只是提案。把它拷贝进活跃记忆库，会让它在所有者见到之前就能被下一个任务
 * 召回——这正是治理层要防止的记忆污染。候选现在留在 Journal 中，直到所有者经
 * MemoryGovernance 提升它们。
 */

/**
 * The request body cap. It has to clear the largest attachment set: four PDF or
 * Word files at 14 MB of base64 each, or a mix with 7 MB images. A 32 KB cap
 * rejected every real screenshot; 40 MB could still reject four 10 MB PDFs.
 * 请求体上限。它必须高于最大的附件组合：四个各 14 MB base64 的 PDF/Word，或与 7 MB
 * 图片混合。32 KB 的上限会拒绝每张真实截图；40 MB 仍可能拒绝四个 10 MB 的 PDF。
 */
const MAX_BODY_CHARACTERS = 60_000_000;
/** Default SSE keepalive cadence for a streaming turn that is waiting quietly. 流式回合安静等待时的默认 SSE 保活节奏。 */
const DEFAULT_STREAM_KEEPALIVE_MS = 10_000;
/** A rendered conversation table is small; this bounds an owner-initiated CSV write. 对话表格很小；这限制所有者发起的 CSV 写入。 */
const MAX_TABLE_CSV_BYTES = 5_000_000;

class RequestBodyTooLargeError extends Error {
  constructor() {
    super("The local request body is too large.");
    this.name = "RequestBodyTooLargeError";
  }
}

async function readJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  let body = "";
  for await (const chunk of request) {
    body += String(chunk);
    if (body.length > MAX_BODY_CHARACTERS) {
      throw new RequestBodyTooLargeError();
    }
  }
  return body.length === 0 ? {} : asRecord(JSON.parse(body) as unknown);
}

function headerValue(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

function runActionStatus(error: unknown): number {
  const message = error instanceof Error ? error.message : "";
  if (message.startsWith("Unknown run:")) return 404;
  // A step mismatch is a conflict with the run's current state, not a server
  // error: the approval no longer describes what is waiting.
  // 步骤不匹配是与 Run 当前状态的冲突，而不是服务器错误：该审批已不再描述正在等待的东西。
  if (message.includes("was issued for step")) return 409;
  if (message.includes("is not waiting for an approval") || message.includes("is not waiting for review") || message.includes("cannot be cancelled")) return 409;
  return 500;
}

function sendJson(response: ServerResponse, status: number, payload: unknown): void {
  // A client that disconnected while a turn waited for capacity still gets a
  // catch-path response attempt; writing to a destroyed socket must be a no-op.
  // 客户端在回合等待容量时断开，仍会走到 catch 里的响应尝试；向已销毁的 socket 写入必须是无操作。
  if (response.writableEnded || response.destroyed) return;
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify(payload));
}

function parsePort(value: string | undefined, fallback: number): number {
  const port = value === undefined ? fallback : Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("CLONE_AI_PORT must be a TCP port between 0 and 65535.");
  }
  return port;
}

interface DashboardView {
  generatedAt: string;
  counts: { approvals: number; reviews: number; questions: number; active: number; completed: number };
  approvals: Array<{ runId: string; title: string; stepId: string; description: string; scopes?: Scope[]; reason?: string }>;
  reviews: MainConversationReview[];
  questions: PendingOwnerQuestion[];
  active: Array<{ runId: string; title: string; status: string; updatedAt: string; currentTool?: string; currentToolAt?: string }>;
  subagents: Array<{ runId: string; title: string; agentId: string; role: string; status: string; summary?: string; updatedAt: string }>;
  completed: Array<{ runId: string; title: string; status: string; updatedAt: string; evidenceCount: number }>;
  memories: Array<{ summary: string; confidence: string }>;
  sessions: SessionSummary[];
  /** Conversations hidden together with their tasks, offered back in the sidebar. 与其任务一起隐藏的对话，在侧栏提供恢复。 */
  deletedConversations: Array<{ id: string; title: string; childCount: number; at: string }>;
  timeline: Array<{ label: string; detail: string; occurredAt: string }>;
}

interface SessionSummary {
  id: string;
  title: string;
  status: string;
  updatedAt: string;
  preview: string;
  /** The conversation that asked for this run; the task record uses it to route a follow-up. 请求该 Run 的对话；任务记录用它来路由后续消息。 */
  conversationId?: string;
  /** The Main Agent conversation that dispatched this run, when it was a Main Agent proposal. 派发该 Run 的 Main Agent 对话（当它由 Main Agent 提案时）。 */
  dispatchedBy?: string;
  /** Set for a run derived from a conversation: it is a task of that chat, not another chat. 由对话派生出的 Run 会带此字段：它是该对话的任务，而不是另一个对话。 */
  parentId?: string;
  /** On the conversation: how many task runs belong to it. 对话上：属于它的任务数。 */
  childCount?: number;
  kind?: "conversation";
  /** The model and effort the composer kept for this conversation. 输入框为该对话保留的模型与强度。 */
  turnChoice?: { model: string; effort: string };
  /** Owner-pinned conversation; explicit setting, not the legacy automatic main row. 所有者手动置顶的对话；不是旧的自动主对话行。 */
  pinned?: boolean;
}

interface ConversationMessage {
  id: string;
  role: "person" | "clone";
  text: string;
  occurredAt: string;
  tone?: "approval" | "success" | "warning";
  /** The run status behind a work update, so the log badge matches the run. 工作更新背后的 Run 状态，使日志标签与 Run 一致。 */
  workStatus?: "completed" | "failed" | "cancelled" | "waiting_review";
}

interface SessionView extends SessionSummary {
  query: string;
  fileChanges?: ReturnType<typeof changeCards>;
  /**
   * The files this conversation or task record produced, already scoped to its
   * own runs and safe to render in a card: the list projection omits the
   * absolute path. Never throws; a failed lookup yields an empty list.
   * 本对话或任务记录产出的文件，已限定在其自身的 Run 内，可安全渲染在卡片上：列表投影
   * 省略绝对路径。绝不抛错；读取失败返回空列表。
   */
  deliverables?: PublicDeliverable[];
  evidenceCount: number;  /**
   * What the run actually produced, not just how many items: the task record
   * lists these so the owner can see the files and reads behind a verdict.
   * Run 实际产出了什么，而不只是条数：任务记录列出它们，所有者才能看到结论背后的文件与读取。
   */
  evidence: Array<{ id: string; kind: string; summary: string; locator?: string; workOrderId?: string; createdAt: string }>;
  plan?: {
    summary: string;
    steps: Array<{ id: string; title: string; risk: string; delegated: boolean; agentId?: string }>;
  };
  subagents: Array<{ runId: string; id: string; title: string; agentId: string; role: string; providerId: string; status: string; summary?: string; evidence?: Array<{ kind: string; summary: string; locator?: string }>; review?: { runId: string; summary: string; unverifiedCriteria: string[] }; updatedAt: string }>;
  approvals: Array<{ runId: string; stepId: string; title?: string; description: string; scopes?: Scope[]; reason?: string }>;
  reviews?: Array<{ runId: string; title: string; verification: VerificationResult; result?: string }>;
  verification?: import("./core/contracts.ts").VerificationResult;
  messages: ConversationMessage[];
  /**
   * The conversation's Main Agent turns, oldest first, each with the context it
   * was given and the work it dispatched. A task record has none: its runs are
   * the record.
   * 对话的主 Agent 回合，旧的在前，每条带模型拿到的上下文与本回合派发的工作。任务记录没有：
   * 它的 Run 就是记录。
   */
  turns?: MainAgentTurnLogEntry[];
  /** How many older turns the pane did not receive; they remain in the audit tab. 面板未接收的更早回合数；它们仍在审计页。 */
  turnsOmitted?: number;
  recalledMemories: Array<{ id: string; summary: string; score: number; matchedTerms: string[] }>;
  activity: Array<{ label: string; detail: string; occurredAt: string }>;
  trace: TraceItem[];
}

/**
 * How many of a conversation's newest turns the pane receives. Older turns
 * stay in the ledger and in the searchable audit tab; returning all of them
 * made one session poll grow with the whole history.
 * 面板接收一个对话最近的多少个回合。更早的回合留在台账与可搜索的审计页；返回全部会让一次
 * 会话轮询随整段历史增长。
 */
const TURN_LOG_LIMIT = 60;
/** Per-field cap for one turn in the session payload; the ledger keeps the full text. 会话载荷中单回合单字段上限；台账保留全文。 */
const TURN_LOG_TEXT_LIMIT = 20_000;

function capTurnLogText(value: string): string {
  return value.length <= TURN_LOG_TEXT_LIMIT ? value : `${value.slice(0, TURN_LOG_TEXT_LIMIT)}\n…[truncated]`;
}

/**
 * One line of the conversation log. A turn carries its query, the context it
 * assembled, the tools it called and the runs it spawned; a legacy history
 * entry carries only text, because that is all the Pi session file recorded.
 * 对话日志的一行。回合带 query、组装出的上下文、调用的工具与派生的 Run；旧历史条目只有文本，
 * 因为 Pi 会话文件记录的只有这些。
 */
interface MainAgentTurnLogEntry {
  id: string;
  kind: "turn" | "history";
  input: string;
  status: "started" | "completed" | "failed" | "interrupted" | "info";
  startedAt: string;
  completedAt?: string;
  durationMs?: number;
  reply?: string;
  error?: string;
  /** The owner-facing failure summary and next step, when the turn failed. 回合失败时面向所有者的原因摘要与下一步。 */
  errorSummary?: string;
  errorGuidance?: string;
  /** Whether the failure is an explicit cancellation, shown as a pause. 是否明确取消并按暂停显示。 */
  errorCancelled?: boolean;
  modelId?: string;
  provider?: string;
  effort?: string;
  promptMaterialHash?: string;
  snapshot?: MainAgentTurnAudit["snapshot"];
  compactions: MainAgentTurnAudit["compactions"];
  toolCalls: MainAgentTurnAudit["toolCalls"];
  /** Completed turns inside the model's history window. 模型历史窗口内的已完成回合数。 */
  priorTurns: number;
  /** Completed turns older than the window, not in the model's context. 窗口之外、未进入模型上下文的已完成回合数。 */
  priorTurnsOmitted: number;
  spawnedRuns: Array<{ id: string; title?: string; status?: string; hidden?: boolean }>;
  /** Whether the Journal has a record for this turn. Journal 中是否有本回合的记录。 */
  journaled: boolean;
}

interface TraceItem {
  sequence: number;
  type: string;
  label: string;
  detail: string;
  occurredAt: string;
}

interface ScheduleView {
  id: string;
  query: string;
  kind: ScheduleKind;
  time?: string;
  weekdays?: number[];
  dayOfMonth?: number;
  month?: number;
  cron?: string;
  intervalMinutes?: number;
  description: string;
  enabled: boolean;
  lastRunKey?: string;
}

if (process.argv[1]?.replaceAll("\\", "/").endsWith("/companion-server.ts") === true) {
  void startCompanionServer()
    .then((companion) => {
      console.log(`clone-ai desktop companion preview: ${companion.url}`);
      const shutdown = (): void => {
        void companion.close().then(() => process.exit(0), () => process.exit(1));
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    })
    .catch((error: unknown) => {
      logJson("error", "companion failed to start", {
        error: error instanceof Error ? error.message : String(error),
      });
      process.exitCode = 1;
    });
}

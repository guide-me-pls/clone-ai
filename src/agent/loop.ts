/**
 * A provider-agnostic agent loop kernel.
 *
 * The Main Agent and execution workers share the same mechanics: a bounded
 * round loop, a typed terminal reason, streamed model calls, tool scheduling
 * that runs safe tools together and unsafe tools as barriers, structured tool
 * results, abort propagation, budgets, and an optional compaction hook. A
 * provider is an adapter; it does not own the loop.
 *
 * 与 Provider 无关的 Agent 循环内核。
 *
 * Main Agent 与执行 Worker 共享同一套机制：有界回合循环、带类型的终止原因、流式模型调用、
 * 安全工具并行/非安全工具屏障的工具调度、结构化工具结果、abort 传播、预算，以及可选的压缩
 * 钩子。Provider 只是适配器，不拥有循环。
 */
import type { ModelUsage } from "../core/contracts.ts";
import { countCharacters, estimateTokens, type TokenCalibrator } from "./token-estimate.ts";

/** A text or image part in a user or tool message. 用户或工具消息中的文本或图片片段。 */
export type AgentContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

/** A message in the loop's provider-neutral transcript. 循环中与 Provider 无关的对话消息。 */
export interface AgentMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | AgentContentPart[] | null;
  /** Provider continuation for this in-memory assistant message. 当前内存 assistant 消息的 Provider 续推理字段。 */
  reasoningContent?: string;
  /** Set on a tool result message; matches the assistant's call id. 工具结果消息上的调用 id，与 assistant 的调用对应。 */
  toolCallId?: string;
  /** Set on an assistant message that requested tools. assistant 请求工具时设置。 */
  toolCalls?: AgentToolCall[];
}

/** One model-requested tool call. 模型请求的一次工具调用。 */
export interface AgentToolCall {
  id: string;
  name: string;
  /** Raw JSON arguments as the model produced them. 模型产出的原始 JSON 参数。 */
  arguments: string;
}

/** The normalized result of one tool call. 一次工具调用的规范化结果。 */
export interface AgentToolResult {
  content: string;
  /**
   * Images the tool produced, forwarded to the model as content parts. A
   * screenshot is the difference between "wrote code I cannot see" and
   * "looked at the render and fixed it"; text-only results forced the first.
   * 工具产出的图片，作为内容片段转给模型。截图决定了是"写完看不见"还是"看了渲染再修"；
   * 纯文本结果只能做到前者。
   */
  images?: Array<{ mimeType: string; data: string }>;
  isError?: boolean;
}

/** A tool the loop may offer to the model. 循环可以提供给模型的工具。 */
export interface AgentToolSpec {
  name: string;
  description: string;
  parameters?: Record<string, unknown>;
  /**
   * Safe tools may run concurrently with each other. An unsafe tool waits for
   * all in-flight tools and makes later tools wait for it.
   * 安全工具可以彼此并发。非安全工具等待所有在途工具，并让后续工具等它。
   */
  parallelSafe?: boolean;
  /**
   * Per-call safety check for tools whose safety depends on arguments, e.g.
   * `dispatch_task` where `responsibility: "read"` is parallel-safe and
   * `responsibility: "write"` is not unless the caller handles write leases.
   * Overrides `parallelSafe` when present.
   * 按调用参数判定并行安全：例如 `dispatch_task` 在 `responsibility: "read"` 时可并发，
   * `responsibility: "write"` 在调用方接管写租约前不可并发。存在时优先于 `parallelSafe`。
   */
  isParallelSafe?: (args: Record<string, unknown>) => boolean;
  run(
    args: Record<string, unknown>,
    context: { toolCallId: string; signal: AbortSignal },
  ): Promise<AgentToolResult>;
}

/** A per-call permission decision. 一次调用的权限决定。 */
export type AgentToolDecision =
  | { behavior: "allow"; updatedInput?: Record<string, unknown>; reason?: string }
  | { behavior: "deny"; reason: string }
  | { behavior: "ask"; reason: string };

/** The tool request a permission check or hook sees. 权限检查或 Hook 看到的工具请求。 */
export interface AgentToolRequest {
  round: number;
  tool: AgentToolSpec;
  call: AgentToolCall;
  input: Record<string, unknown>;
  /** The conversation this tool call belongs to, when the caller has one. 本次工具调用所属的对话（调用方有时）。 */
  conversationId?: string;
}

/** Pre/post tool hooks. Pre hooks may tighten a decision or rewrite input. 工具前后 Hook；前置 Hook 可以收紧决定或改写输入。 */
export interface AgentHooks {
  preToolUse?: (request: AgentToolRequest) => AgentToolDecision | void | Promise<AgentToolDecision | void>;
  postToolUse?: (request: AgentToolRequest & {
    result: AgentToolResult;
    isError: boolean;
    durationMs: number;
  }) => void | Promise<void>;
}

/** The character set every OpenAI-compatible provider accepts for a function name. 所有 OpenAI 兼容 Provider 接受的函数名字符集。 */
const PROVIDER_NAME = /^[a-zA-Z0-9_-]{1,64}$/;

/**
 * A model that keeps making the same call with the same result is not making
 * progress, even though each round technically adds a request. The loop counts
 * every executed call's identity across the turn, warns at three occurrences and
 * stops at five. Counting adjacent batches was not enough: an A/B alternation
 * never repeats adjacently, and a changing call beside an identical poll
 * changed the whole batch. The external gateway that caught the 2026-11-19
 * polling loop used eight; a local guard must fire before a provider can
 * misreport the stop as a model answer.
 * 模型反复发出同一个调用、得到同样的结果，即使每一轮都多了一次请求，也没有进展。循环按回合
 * 统计每个已执行调用的身份，在第三次出现时提示、第五次时停下。只比较相邻批次不够：A/B 交替
 * 从不相邻重复，而相同轮询旁边一个变化的调用会改变整批。2026-11-19 的轮询循环被外部网关在
 * 第八次拦下；本机守卫必须更早，才能避免 Provider 把这次停止误报成模型回答。
 */
const REPEAT_WARN_AT = 3;
const REPEAT_STOP_AT = 5;

/**
 * Finish reasons that mean the model stopped normally. Anything else a provider
 * reports is a stop, not an answer: content filtering, safety, or a
 * provider-specific guard. Naming it keeps the caller from presenting a
 * stopped turn as complete.
 * 表示模型正常结束的 finish reason。Provider 报告的其它值都是停止而不是回答：内容过滤、
 * 安全策略或 Provider 专属守卫。点名它，调用方就不会把停止的回合当作完成。
 */
const NORMAL_FINISH_REASONS = new Set([
  "stop",
  "end_turn",
  "stop_sequence",
  "completed",
  // Providers report these when the model stopped to ask for tools; they are
  // normal completions of the model call, not a failed or truncated answer.
  // Provider 在模型停下请求调用工具时报告这些值；它们是模型调用的正常结束，
  // 不是失败或被截断的回答。
  "tool_calls",
  "tool_use",
  "function_call",
]);

/**
 * Finish reasons that mean the output was cut off by a token limit. Spelled
 * differently per provider; all of them mean the answer is incomplete.
 * 表示输出被 token 上限截断的 finish reason。各 Provider 拼写不同，含义都是回答不完整。
 */
const TRUNCATED_FINISH_REASONS = new Set([
  "length",
  "max_tokens",
  "max_completion_tokens",
  "max_output_tokens",
  "model_length",
]);

/**
 * The name a provider will accept, derived from the tool's own name.
 *
 * Tools are named for humans (`Skill(release-notes)`, `docs.search`), but a
 * provider rejects anything outside `[a-zA-Z0-9_-]`. The mapping is stable and
 * deterministic, and `providerToolName` holds the reverse table so a call the
 * model makes maps back to the real tool.
 * Provider 会接受的名字，由工具名派生。
 *
 * 工具是给人命名的（`Skill(release-notes)`、`docs.search`），但 Provider 只接受
 * `[a-zA-Z0-9_-]`。映射稳定且确定，`providerToolName` 持有反向表，模型发起的调用能映射回真工具。
 */
export function toProviderToolName(name: string): string {
  if (PROVIDER_NAME.test(name)) return name;
  const cleaned = name.replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
  const hash = [...name].reduce((value, character) => (value * 31 + character.charCodeAt(0)) % 0xffffffff, 7);
  return `${cleaned.slice(0, 48) || "tool"}_${hash.toString(36).slice(0, 6)}`;
}

/** One model call request. 一次模型调用请求。 */
export interface AgentModelRequest {
  messages: AgentMessage[];
  tools: AgentToolSpec[];
  signal: AbortSignal;
  onDelta?: (delta: string) => void;
}

/** One model call response. 一次模型调用响应。 */
export interface AgentModelResponse {
  content: string | null;
  toolCalls: AgentToolCall[];
  reasoningContent?: string;
  usage?: ModelUsage;
  finishReason?: string;
  /**
   * Time from request start to the first visible streamed token, when the
   * adapter can observe it. Absent means the provider did not expose a
   * streamed first chunk; it is not the same as zero.
   * 从请求开始到首个可见流式 token 的时间（Adapter 能观察时）。缺省表示 Provider
   * 没有暴露首个流式 chunk，而不是零。
   */
  firstTokenMs?: number;
}

/** A provider adapter. 一个 Provider 适配器。 */
export interface AgentModel {
  complete(request: AgentModelRequest): Promise<AgentModelResponse>;
}

/** Why the loop stopped. 循环终止的原因。 */
export type AgentTerminalReason =
  | "completed"
  | "empty_response"
  | "max_turns"
  | "budget_exhausted"
  | "aborted"
  | "model_error"
  | "no_progress";

/** A loop event; callers map these onto their journal or UI. 循环事件；调用方映射到 Journal 或 UI。 */
export type AgentLoopEvent =
  | { type: "turn_started"; maxRounds?: number }
  | { type: "model_call_started"; round: number }
  | { type: "model_call_completed"; round: number; usage?: ModelUsage; toolCalls: number; firstTokenMs?: number }
  | { type: "compaction"; round: number; estimatedTokens: number; before: number; after: number; afterTokens?: number }
  | { type: "steering_intercepted"; round: number; withheldToolCalls: number }
  | { type: "tool_started"; round: number; toolCallId: string; tool: string; arguments: string }
  | { type: "tool_decision"; round: number; toolCallId: string; tool: string; behavior: "allow" | "deny"; reason?: string }
  | {
    type: "tool_completed";
    round: number;
    toolCallId: string;
    tool: string;
    isError: boolean;
    durationMs: number;
    truncated: boolean;
    denied?: boolean;
  }
  | { type: "budget_exhausted"; kind: "rounds" | "tool_calls" | "tokens" | "duration"; limit: number }
  /** The same call returned the same result too many times in a row. 同一调用连续返回同样结果太多次。 */
  | { type: "no_progress"; tool: string; repeats: number }
  | { type: "turn_completed"; reason: AgentTerminalReason; replyLength: number }
  | { type: "turn_failed"; reason: AgentTerminalReason; error: string };

/** Retry policy for transient model-call failures. 模型调用瞬时失败的有限重试策略。 */
export interface AgentRetryPolicy {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  isRetryable?: (error: unknown) => boolean;
}

export interface AgentToolResultBudget {
  /** Characters kept from one tool result; the middle is truncated. 单个工具结果保留的字符数，中间被截断。 */
  perResultChars?: number;
  /** Characters kept across all tool results in one round. 单回合所有工具结果保留的总字符数。 */
  totalChars?: number;
  /**
   * Characters of tool-result text that one request may carry, counted over
   * the whole transcript; the oldest results are cut first. Without it a
   * result stays in every later request of the turn.
   * 一次请求可携带的工具结果文本字符数，按整段对话记录计算；最旧的结果先被裁剪。
   * 不设置时，一条结果会留在本回合之后的每一次请求里。
   */
  transcriptChars?: number;
  /**
   * Monotonic, zero-model-call pruning of stale tool results in the current
   * turn: once an older text result is replaced by a fixed stub naming its
   * tool and arguments (or an old screenshot is removed), it never changes
   * again, keeping subsequent prefixes byte-identical for KV-cache hits.
   * 零模型调用的单调旧工具结果清理：一旦旧文本结果换成固定占位符或旧截图移除后不再变化，
   * 后续前缀保持逐字一致，命中 KV Cache。
   */
  staleToolPrune?: {
    /** Number of newest tool results kept verbatim text-wise. 保留最新多少条工具结果的文本不动。 */
    keepRecent?: number;
    /** Number of most recent tool-result images kept. 最多保留最近几张工具结果图片。 */
    keepImages?: number;
    /** Text results shorter than this are never stubbed. 短于该字符数的文本结果不替换。 */
    minChars?: number;
  };
}

export interface AgentLoopOptions {
  model: AgentModel;
  tools: AgentToolSpec[];
  /** Initial messages, including the system prompt. 初始消息，包含 System Prompt。 */
  messages: AgentMessage[];
  /** Maximum model rounds; absent means the model decides when to stop. 最大模型回合数；缺省表示由模型决定何时停下。 */
  maxRounds?: number;
  /** Maximum tool calls across the turn. 整个回合的最大工具调用次数。 */
  maxToolCalls?: number;
  /** Maximum wall-clock duration across the turn. 整个回合的最大墙钟时长。 */
  maxDurationMs?: number;
  /** Maximum total tokens reported by the provider. Provider 报告的总 token 上限。 */
  maxTotalTokens?: number;
  signal?: AbortSignal;
  onDelta?: (delta: string) => void;
  onEvent?: (event: AgentLoopEvent) => void | Promise<void>;
  /** May request a final verification pass inside this turn's existing budgets. 可在当前预算内追加最后一次复核。 */
  beforeFinish?: (context: { truncated: boolean }) => string | undefined;
  /** Optional earlier wrap-up and its instructions. 可选的提前收尾轮次与提示。 */
  wrapUp?: { remainingRounds: number; instructions: string };
  /**
   * When true and `maxRounds` is set, the final remaining round offers no
   * tools and asks the model for its best answer from what it already has,
   * so a turn cannot end on an unexecuted tool call without a reply.
   * 为 true 且设置了 `maxRounds` 时，最后一个剩余轮次不再提供工具，并要求模型基于已有信息
   * 给出最佳回答，避免回合停在未执行的工具调用上没有答复。默认 false（保持旧行为）。
   */
  finalRoundNoTools?: boolean;
  /**
   * When true, a turn stopped by the repeated-call guard still gets one final
   * no-tools model call asking for a best-effort report. A non-empty answer
   * completes the turn; an empty one keeps the `no_progress` failure. Off by
   * default so Workers keep the strict failure semantics.
   * 为 true 时，被重复调用守卫停下的回合仍会做一次不带工具的最终模型调用，要求尽力汇报。
   * 有非空答复则回合完成；空答复保留 `no_progress` 失败。默认关闭，Worker 保持严格失败语义。
   */
  finalAnswerOnNoProgress?: boolean;
  /**
   * Optional per-round checkpoint. Return text to append as a system message.
   * 可选的逐轮检查点。返回文本时追加一条系统消息。
   */
  checkpoint?: (context: { round: number; maxRounds: number; remainingRounds: number }) => string | undefined;
  /** Per-call authorization; deny/ask is returned to the model as a tool error. 逐次授权；deny/ask 作为工具错误返回给模型。 */
  authorize?: (request: AgentToolRequest) => AgentToolDecision | Promise<AgentToolDecision>;
  /** Resolves an `ask`; without it an ask becomes a denial. 解决 `ask`；缺省时 ask 变为拒绝。 */
  requestApproval?: (request: AgentToolRequest & { reason: string }) => boolean | Promise<boolean>;
  hooks?: AgentHooks;
  /**
   * Drains owner follow-ups sent while this turn is running. The loop appends
   * each returned text as a user message before the next model call.
   * 排空本回合运行期间所有者发来的跟进。循环在下一次模型调用之前把每条文本作为 user
   * 消息追加。
   */
  drainQueuedInput?: () => string[] | Promise<string[]>;
  /** The conversation this turn belongs to, exposed to hooks. 本回合所属的对话，供 Hook 使用。 */
  conversationId?: string;
  toolResultBudget?: AgentToolResultBudget;
  /** Called when the estimated transcript exceeds the threshold. 估计对话超过阈值时调用。 */
  compact?: (messages: AgentMessage[], context: { round: number; estimatedTokens: number }) => Promise<AgentMessage[]>;
  compactThresholdTokens?: number;
  estimateTokens?: (messages: AgentMessage[]) => number;
  /**
   * Learns the provider's real characters-per-token from its usage reports, so
   * the estimate is calibrated instead of guessed. Without one the loop uses
   * the conservative bootstrap ratio.
   * 从 Provider 的用量报告里学习真实的每 token 字符数，使估算经过标定而不是猜测。
   * 不提供时循环使用保守的引导比例。
   */
  calibrator?: TokenCalibrator;
  retry?: AgentRetryPolicy;
}

export interface AgentLoopResult {
  reply: string;
  terminalReason: AgentTerminalReason;
  error?: string;
  messages: AgentMessage[];
  usage: { inputTokens: number; outputTokens: number; totalTokens: number; modelCalls: number };
  /** First visible token across the turn, when a provider exposed one. 本回合首个可见 token；Provider 暴露时存在。 */
  firstTokenMs?: number;
  toolCalls: number;
  rounds: number;
  durationMs: number;
}

/**
 * Run one bounded agent turn.
 *
 * The loop continues only when the model requested tools; a terminal reason is
 * always returned, never thrown, so callers can journal why it stopped.
 * 运行一个有界的 Agent 回合。
 *
 * 只有模型请求了工具才继续；循环总是返回终止原因而不是抛出，调用方可以记录“为什么停止”。
 */
export async function runAgentLoop(options: AgentLoopOptions): Promise<AgentLoopResult> {
  const startedAt = Date.now();
  // A round cap is optional. Without one the loop runs until the model stops
  // asking for tools, the turn is aborted, or a duration/tool/token budget
  // stops it — the model, not an arbitrary number, decides when to pause.
  // 轮次上限是可选的。没有上限时，循环一直运行到模型不再请求工具、回合被中止，或时长/工具/
  // token 预算把它停下——决定何时暂停的是模型，而不是一个任意数字。
  const maxRounds = options.maxRounds === undefined ? undefined : Math.max(1, options.maxRounds);
  const messages = [...options.messages];
  const tools = options.tools;
  const usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, modelCalls: 0 };
  let firstTokenMs: number | undefined;
  let reply = "";
  let toolCalls = 0;
  let rounds = 0;
  let terminalReason: AgentTerminalReason | undefined;
  let terminalError: string | undefined;
  let budgetNoticeSent = false;
  let finalRoundNoticeSent = false;
  // Non-visual calls: each call's identity and how many times this turn produced it.
  // 非视觉调用：每次调用的身份及其本回合出现次数。
  // A model that alternates two identical polls, or hides one beside a changing
  // read, is still making no progress; adjacent-batch equality saw neither.
  // 本回合每个已执行调用的身份及其出现次数。模型在两个相同轮询之间交替、或把轮询藏在会变化的
  // 读取旁边，仍然没有进展；相邻批次相等看不见这两种形状。
  const callRepeats = new Map<string, number>();
  const prunedToolCallIds = new Set<string>();
  let lastImageFingerprint = "";
  let lastImageStreak = 0;

  await emit(options, { type: "turn_started", ...(maxRounds === undefined ? {} : { maxRounds }) });

  const stop = (reason: AgentTerminalReason, error?: string): void => {
    terminalReason = reason;
    if (error !== undefined) terminalError = error;
  };
  const drainQueuedInput = async (): Promise<boolean> => {
    if (options.drainQueuedInput === undefined) return false;
    const queued = await options.drainQueuedInput();
    let appended = false;
    for (const text of queued) {
      if (text.trim().length === 0) continue;
      messages.push({ role: "user", content: text });
      appended = true;
    }
    return appended;
  };

  for (let round = 0; maxRounds === undefined || round < maxRounds; round += 1) {
    if (isAborted(options.signal)) {
      stop("aborted", "The turn was cancelled.");
      break;
    }
    if (exceedsDuration(options.maxDurationMs, startedAt)) {
      await emit(options, { type: "budget_exhausted", kind: "duration", limit: options.maxDurationMs! });
      stop("budget_exhausted", `The turn exceeded its ${options.maxDurationMs}ms budget.`);
      break;
    }
    if (options.maxTotalTokens !== undefined && usage.totalTokens >= options.maxTotalTokens) {
      await emit(options, { type: "budget_exhausted", kind: "tokens", limit: options.maxTotalTokens });
      stop("budget_exhausted", `The turn reached its ${options.maxTotalTokens}-token budget.`);
      break;
    }

    // Reserve the tail of the round budget for a final answer. Without this a
    // builder keeps polishing until the hard limit and is reported as a failure
    // even when the artifact is complete. Two rounds remain: one to run the last
    // essential check, one to answer. With no cap the model decides when to
    // stop, so there is no tail to reserve.
    // 为最终回答预留轮次尾部。没有这条，构建型任务会一直打磨到硬上限，即使工件已完成也会被判失败。
    // 剩余两轮：一轮做最后的必要检查，一轮回答。没有上限时，由模型决定何时停下，因此没有可预留的尾部。
    const remainingRounds = maxRounds === undefined ? undefined : maxRounds - round;
    if (!budgetNoticeSent && remainingRounds !== undefined && remainingRounds <= (options.wrapUp?.remainingRounds ?? 2) && remainingRounds > 0) {
      budgetNoticeSent = true;
      messages.push({
        role: "system",
        content: `Budget notice: only ${remainingRounds} model round(s) remain before the hard limit. `
          + (options.wrapUp?.instructions ?? "Stop starting new subtasks, searches or speculative checks now. Finish only the essential remaining step, then answer the user's request directly and concisely using what you have. Do not start new work."),
      });
    }
    const finalRoundNoTools = options.finalRoundNoTools === true && remainingRounds === 1;
    if (finalRoundNoTools && !finalRoundNoticeSent) {
      finalRoundNoticeSent = true;
      messages.push({
        role: "system",
        content: "Final round: tools are no longer available. Give your best final answer to the user's request right now using the information already gathered. If information is still missing, state what you found and what is missing honestly instead of making a tool call.",
      });
    }
    if (remainingRounds !== undefined) {
      const checkpoint = options.checkpoint?.({ round, maxRounds: maxRounds!, remainingRounds });
      if (checkpoint !== undefined && checkpoint.trim().length > 0) {
        messages.push({ role: "system", content: checkpoint });
      }
    }

    // A follow-up sent while the turn is running belongs at the next model
    // boundary, not after the turn has already committed to an assumption.
    // 回合运行期间发来的跟进应进入下一个模型边界，而不是等回合已经押定一个假设之后。
    await drainQueuedInput();

    // The transcript budget runs before every model call, so it bounds what
    // the model is about to see and not only the newest batch of results.
    // 对话记录预算在每次调用模型之前运行，因此它约束的是模型将要看到的内容，而不只是最新一组结果。
    applyStaleToolPrune(messages, options.toolResultBudget?.staleToolPrune, tools, prunedToolCallIds, () => {});
    applyTranscriptResultBudget(messages, options.toolResultBudget?.transcriptChars);

    // Two consecutive compactions that remove nothing mean the newest turn alone
    // exceeds the window; stop with a typed reason instead of journaling the
    // same useless record every round.
    // 连续两次压缩都没有减少，说明仅最新一轮就超过窗口；以带类型的原因停止，而不是每轮记下同一条
    // 无用的记录。
    // A compaction replaces the transcript, so a call identical to one made
    // before it is a legitimate re-read of content that was summarised away,
    // not a stuck loop. The repeat counts start again from the new transcript.
    // 压缩会替换转录，因此与压缩前相同的调用是对被摘要掉内容的合法重读，而不是卡死的循环。
    // 重复计数从新转录重新开始。
    const progressed = await compactIfNeeded(options, messages, round, () => callRepeats.clear());
    if (!progressed) {
      await emit(options, { type: "budget_exhausted", kind: "tokens", limit: options.compactThresholdTokens ?? 0 });
      stop("budget_exhausted", `Compaction cannot bring the transcript below ${options.compactThresholdTokens} tokens; the newest turn alone exceeds the window.`);
      break;
    }

    rounds += 1;
    await emit(options, { type: "model_call_started", round });
    let response: AgentModelResponse;
    const durationLimit = options.maxDurationMs;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    let deadlineError: Error | undefined;
    try {
      const modelTools = finalRoundNoTools ? [] : tools;
      if (durationLimit !== undefined && Number.isFinite(durationLimit) && durationLimit > 0) {
        const remainingMs = durationLimit - (Date.now() - startedAt);
        const deadline = new AbortController();
        const signal = options.signal === undefined ? deadline.signal : AbortSignal.any([options.signal, deadline.signal]);
        const error = new Error(`The turn exceeded its ${durationLimit}ms budget.`);
        deadlineError = error;
        if (remainingMs <= 0) throw error;
        const expiry = new Promise<never>((_, reject) => {
          deadlineTimer = setTimeout(() => {
            reject(error);
            deadline.abort(error);
          }, remainingMs);
        });
        response = await Promise.race([completeWithRetry({ ...options, signal }, messages, modelTools), expiry]);
      } else {
        response = await completeWithRetry(options, messages, modelTools);
      }
    } catch (error: unknown) {
      if (isAborted(options.signal)) {
        stop("aborted", "The turn was cancelled.");
      } else if (deadlineError !== undefined && error === deadlineError) {
        await emit(options, { type: "budget_exhausted", kind: "duration", limit: durationLimit! });
        stop("budget_exhausted", deadlineError.message);
      } else {
        stop("model_error", error instanceof Error ? error.message : String(error));
      }
      break;
    } finally {
      clearTimeout(deadlineTimer);
    }
    usage.modelCalls += 1;
    if (response.usage !== undefined) {
      // The provider just told us what the request cost; learn from it so the
      // next estimate is measured rather than guessed.
      // Provider 刚告诉我们这次请求花了多少；据此学习，使下一次估算是测量而不是猜测。
      options.calibrator?.observe(
        countCharacters(messages, tools).characters,
        response.usage.inputTokens ?? response.usage.totalTokens,
      );
      usage.inputTokens += response.usage.inputTokens ?? 0;
      usage.outputTokens += response.usage.outputTokens ?? 0;
      usage.totalTokens += response.usage.totalTokens ?? 0;
    }
    if (response.content !== null && response.content.length > 0) reply += response.content;
    await emit(options, {
      type: "model_call_completed",
      round,
      ...(response.usage === undefined ? {} : { usage: response.usage }),
      toolCalls: response.toolCalls.length,
      ...(response.firstTokenMs === undefined ? {} : { firstTokenMs: response.firstTokenMs }),
    });
    if (firstTokenMs === undefined && response.firstTokenMs !== undefined) firstTokenMs = response.firstTokenMs;

    messages.push({
      role: "assistant",
      content: response.content,
      ...(response.reasoningContent === undefined ? {} : { reasoningContent: response.reasoningContent }),
      ...(response.toolCalls.length === 0 ? {} : { toolCalls: response.toolCalls }),
    });
    if (response.toolCalls.length === 0) {
      // `finish_reason` is how a provider says the answer was cut off. Reading
      // it is the difference between "the model finished" and "the model ran
      // out of output tokens mid-sentence", and the callers report the second
      // as a failure so a truncated answer is never presented as complete.
      // `finish_reason` 是 Provider 说明回答被截断的方式。读取它，才能区分"模型说完了"与
      // "模型在句子中间用完输出 token"；调用方把后者报为失败，使被截断的回答永远不会被当作完成。
      const truncated = TRUNCATED_FINISH_REASONS.has(response.finishReason ?? "");
      // A provider can stop for a reason that is not an answer: content
      // filtering, safety, or a provider-specific guard. Presenting that as a
      // completed turn hides the stop from the owner; name it instead.
      // Provider 可能因非回答的原因停止：内容过滤、安全策略或 Provider 专属守卫。把它当作
      // 完成的回合会向所有者隐藏这次停止；点名它。
      const stopped = !truncated
        && response.finishReason !== undefined
        && !NORMAL_FINISH_REASONS.has(response.finishReason);
      if (!stopped && !isAborted(options.signal) && (remainingRounds === undefined || remainingRounds > 1)) {
        const followUp = options.beforeFinish?.({ truncated });
        if (followUp !== undefined) {
          messages.push({ role: "user", content: followUp });
          reply = "";
          continue;
        }
        // A follow-up can arrive while the final answer is being generated.
        // It still belongs to this turn, so give the model one more boundary
        // instead of dropping the owner's correction after the stream ends.
        // 最终回答生成期间也可能到达跟进。它仍属于本回合，因此再给模型一个边界，
        // 而不是在流结束后丢掉所有者的纠正。
        if (await drainQueuedInput()) {
          reply = "";
          continue;
        }
      }
      stop(
        truncated || stopped ? "model_error" : reply.trim().length === 0 ? "empty_response" : "completed",
        truncated
          ? `The model's answer was cut off (finish_reason: ${response.finishReason}).`
          : stopped
            ? `The model stopped without completing an answer (finish_reason: ${response.finishReason}).`
            : undefined,
      );
      break;
    }

    // A provider that reports a non-normal finish reason is saying the answer
    // is not complete even when it attached tool calls: a truncated or
    // content-filtered response may carry a half-formed action, so no tool is
    // executed. Pair every call with a synthetic result (the transcript must
    // stay valid) and fail the turn instead of running it.
    // Provider 报告非正常 finish reason 时，即使附带工具调用，也说明回答不完整：
    // 被截断或被内容过滤的响应可能带着半成品动作，因此不执行任何工具。为每个调用补一条
    // 合成结果（对话必须保持有效），然后让回合失败而不是执行它。
    if (response.finishReason !== undefined && !NORMAL_FINISH_REASONS.has(response.finishReason)) {
      const cutOff = TRUNCATED_FINISH_REASONS.has(response.finishReason ?? "");
      appendSyntheticResults(
        messages,
        response.toolCalls,
        cutOff
          ? `Tool call not executed: the model's answer was cut off (finish_reason: ${response.finishReason}).`
          : `Tool call not executed: the model stopped without completing an answer (finish_reason: ${response.finishReason}).`,
      );
      if (isAborted(options.signal)) {
        stop("aborted", "The turn was cancelled.");
      } else {
        stop(
          "model_error",
          cutOff
            ? `The model's answer was cut off (finish_reason: ${response.finishReason}); its tool calls were not executed.`
            : `The model stopped without completing an answer (finish_reason: ${response.finishReason}); its tool calls were not executed.`,
        );
      }
      break;
    }

    if (options.maxTotalTokens !== undefined && usage.totalTokens >= options.maxTotalTokens) {
      // Keep tool-call pairing even when the turn stops before execution.
      // 即使回合在执行前停止，也保持 tool call 与 result 的配对。
      appendSyntheticResults(messages, response.toolCalls, "Tool call skipped: the turn reached its token budget.");
      await emit(options, { type: "budget_exhausted", kind: "tokens", limit: options.maxTotalTokens });
      stop("budget_exhausted", `The turn reached its ${options.maxTotalTokens}-token budget.`);
      break;
    }

    // Steering barrier: owner input that arrived while the model was generating
    // takes effect BEFORE any of these tool calls run (never execute a superseded write).
    // 转向闸：模型生成期间到达的所有者指令在任何工具执行之前生效（绝不执行已过期的写操作）。
    if (options.drainQueuedInput !== undefined && !isAborted(options.signal)) {
      const arrived = await options.drainQueuedInput();
      const cleaned = arrived.filter((t) => t.trim().length > 0);
      if (cleaned.length > 0) {
        for (const call of response.toolCalls) {
          appendSyntheticResults(messages, [call], "Tool call withheld (not executed): new owner instructions arrived while you were thinking. Read the owner's latest message below and decide what to do next.");
        }
        await emit(options, { type: "steering_intercepted", round, withheldToolCalls: response.toolCalls.length });
        for (const text of cleaned) messages.push({ role: "user", content: text });
        reply = "";
        continue;
      }
    }

    const batch = await executeToolBatch({
      options,
      tools,
      calls: response.toolCalls,
      round,
      usedToolCalls: toolCalls,
    });
    toolCalls += batch.executed;
    messages.push(...batch.messages);
    if (!batch.budgetHit && batch.executed > 0) {
      // Successful calls repeat by arguments and result; failures repeat by
      // result even when arguments change. Counts persist across the turn, and
      // a changed result is progress. Warn before stopping to allow a new approach.
      // 成功调用按参数和结果判重；失败即使参数变化也按结果判重。计数贯穿整个回合，
      // 结果变化即是进展。停止前先警告，让模型有机会改变做法。
      let repeated = 0;
      let repeatedTool = "";
      // Text-only results keep cumulative per-fingerprint counts so A/B polling
      // loops are caught. Image-bearing observations use a consecutive streak so
      // switching between views (returning to an unchanged screen) is not mistaken
      // for being stuck; only 5 consecutive unchanged images stop the turn.
      // 纯文本结果沿用按指纹累计次数（保住交替轮询保护）；带图像的观察使用“连续未变化”计数，
      // 切换视图后画面重现不算卡死，只有连续 5 次画面都没变化才中止。
      for (const [index, call] of response.toolCalls.entries()) {
        const isFailure = batch.failures[index];
        if (isFailure === undefined) continue;
        const resultMsg = batch.messages[index];
        const hasImage = resultMsg !== undefined && Array.isArray(resultMsg.content) && resultMsg.content.some((part) => part.type === "image_url");
        const fingerprint = callFingerprint(call, resultMsg, isFailure);
        let count: number;
        if (hasImage && !isFailure) {
          count = fingerprint === lastImageFingerprint ? lastImageStreak + 1 : 1;
          lastImageFingerprint = fingerprint;
          lastImageStreak = count;
        } else {
          count = (callRepeats.get(fingerprint) ?? 0) + 1;
          callRepeats.set(fingerprint, count);
          lastImageFingerprint = "";
          lastImageStreak = 0;
        }
        if (count > repeated) {
          repeated = count;
          repeatedTool = call.name;
        }
      }
      if (repeated >= REPEAT_STOP_AT) {
        await emit(options, { type: "no_progress", tool: repeatedTool, repeats: repeated });
        const noProgressError = `The agent called ${repeatedTool} ${repeated} times with the same result in this turn; `
          + "the turn was stopped because it was making no progress.";
        if (options.finalAnswerOnNoProgress === true && !isAborted(options.signal)) {
          const finalMessages: AgentMessage[] = [...messages, {
            role: "system",
            content: "No progress: the same call kept returning the same result, so tools are no longer available. "
              + "Give your best final answer to the user's request right now using the information already gathered. "
              + "State what was completed, what failed, and what is still missing honestly instead of making a tool call.",
          }];
          try {
            const finalResponse = await completeWithRetry(options, finalMessages, []);
            usage.modelCalls += 1;
            if (finalResponse.usage !== undefined) {
              usage.inputTokens += finalResponse.usage.inputTokens ?? 0;
              usage.outputTokens += finalResponse.usage.outputTokens ?? 0;
              usage.totalTokens += finalResponse.usage.totalTokens ?? 0;
            }
            const finalText = finalResponse.content?.trim() ?? "";
            if (finalText.length > 0) {
              messages.push({ role: "assistant", content: finalResponse.content });
              reply = finalResponse.content ?? finalText;
              stop("completed");
              break;
            }
          } catch {
            // The final answer is best effort; the no-progress failure below is kept.
            // 最终答复是尽力而为；失败时保留下面的 no_progress 失败。
          }
        }
        stop(
          "no_progress",
          noProgressError,
        );
        break;
      }
      if (repeated === REPEAT_WARN_AT) {
        messages.push({
          role: "system",
          content: `No progress: ${repeatedTool} has returned the same result ${repeated} times in this turn. `
            + "Repeating it cannot advance the work. Change the approach, use a different tool, "
            + "or answer with what you have now.",
        });
      }
    }
    if (batch.budgetHit) {
      await emit(options, { type: "budget_exhausted", kind: "tool_calls", limit: options.maxToolCalls ?? 0 });
      stop("budget_exhausted", batch.budgetHitMessage ?? "The turn reached its tool-call budget.");
      break;
    }
    if (isAborted(options.signal)) {
      stop("aborted", "The turn was cancelled.");
      break;
    }
    if (exceedsDuration(options.maxDurationMs, startedAt)) {
      await emit(options, { type: "budget_exhausted", kind: "duration", limit: options.maxDurationMs! });
      stop("budget_exhausted", `The turn exceeded its ${options.maxDurationMs}ms budget.`);
      break;
    }
    if (maxRounds !== undefined && round === maxRounds - 1) {
      await emit(options, { type: "budget_exhausted", kind: "rounds", limit: maxRounds });
      stop("max_turns", `The agent reached its ${maxRounds}-round limit without a final answer.`);
    }
  }

  const reason: AgentTerminalReason = terminalReason ?? "max_turns";
  const reasonError = terminalError ?? (maxRounds === undefined
    ? "The agent stopped without a final answer."
    : `The agent reached its ${maxRounds}-round limit without a final answer.`);
  const result: AgentLoopResult = {
    reply: reply.trim(),
    terminalReason: reason,
    ...(terminalError === undefined ? {} : { error: terminalError }),
    messages,
    usage,
    ...(firstTokenMs === undefined ? {} : { firstTokenMs }),
    toolCalls,
    rounds,
    durationMs: Math.max(0, Date.now() - startedAt),
  };
  if (reason === "completed" || reason === "empty_response") {
    await emit(options, { type: "turn_completed", reason, replyLength: result.reply.length });
  } else {
    await emit(options, { type: "turn_failed", reason, error: reasonError });
  }
  return result;
}

interface ToolBatchResult {
  messages: AgentMessage[];
  failures: Array<boolean | undefined>;
  executed: number;
  budgetHit: boolean;
  budgetHitMessage?: string;
}

/**
 * Execute one assistant tool-call batch.
 *
 * Consecutive safe tools run together; an unsafe tool is a barrier and runs
 * alone. Results are emitted in the model's call order, even when the safe
 * group finishes out of order. Budget-refused calls still get a tool result so
 * the transcript stays paired.
 *
 * 执行一批 assistant 工具调用。
 *
 * 连续的安全工具一起运行；非安全工具是屏障，单独运行。结果按模型调用顺序返回，即使安全组
 * 完成的顺序不同。被预算拒绝的调用仍会得到一条工具结果，保持转录配对。
 */
async function executeToolBatch(input: {
  options: AgentLoopOptions;
  tools: AgentToolSpec[];
  calls: AgentToolCall[];
  round: number;
  usedToolCalls: number;
}): Promise<ToolBatchResult> {
  const { options, tools, calls, round } = input;
  const messages: AgentMessage[] = new Array(calls.length);
  const failures: Array<boolean | undefined> = new Array(calls.length);
  let executed = 0;
  let budgetHit = false;
  let budgetHitMessage: string | undefined;
  let index = 0;

  while (index < calls.length) {
    if (isAborted(options.signal)) {
      for (; index < calls.length; index += 1) {
        messages[index] = synthetic(calls[index]!, "Tool call not executed: the turn was cancelled.");
      }
      break;
    }
    const remaining = options.maxToolCalls === undefined ? calls.length : Math.max(0, options.maxToolCalls - input.usedToolCalls - executed);
    if (remaining === 0) {
      for (; index < calls.length; index += 1) {
        messages[index] = synthetic(calls[index]!, "Tool call skipped: the turn reached its tool-call budget.");
      }
      budgetHit = true;
      budgetHitMessage = `The turn reached its ${options.maxToolCalls}-tool-call budget.`;
      break;
    }

    const safe = isSafe(tools, calls[index]!);
    const group: AgentToolCall[] = [calls[index++]!];
    while (safe && index < calls.length && isSafe(tools, calls[index]!)) {
      group.push(calls[index]!);
      index += 1;
    }
    const runnable = group.slice(0, remaining);
    const blocked = group.slice(remaining);
    if (blocked.length > 0) {
      budgetHit = true;
      budgetHitMessage = `The turn reached its ${options.maxToolCalls}-tool-call budget.`;
    }

    const outcomes = await Promise.all(runnable.map(async (call, offset) => {
      const result = await executeOne({
        options,
        tools,
        call,
        round,
      });
      executed += 1;
      return { index: index - group.length + offset, result };
    }));
    for (const outcome of outcomes) {
      messages[outcome.index] = outcome.result.message;
      failures[outcome.index] = outcome.result.isFailure;
    }
    for (let block = 0; block < blocked.length; block += 1) {
      const blockedIndex = index - blocked.length + block;
      messages[blockedIndex] = synthetic(blocked[block]!, "Tool call skipped: the turn reached its tool-call budget.");
    }
    if (budgetHit) break;
  }

  for (let missing = 0; missing < calls.length; missing += 1) {
    if (messages[missing] === undefined) {
      messages[missing] = synthetic(calls[missing]!, "Tool call not executed.");
    }
  }
  applyTotalResultBudget(messages, options.toolResultBudget?.totalChars);
  return {
    messages,
    failures,
    executed,
    budgetHit,
    ...(budgetHitMessage === undefined ? {} : { budgetHitMessage }),
  };
}

/**
 * Keep the aggregate tool-result text within a round budget by truncating the
 * oldest results first. The newest result is the one the model just asked for.
 * 通过优先截断最旧的结果，把单回合工具结果总文本保持在预算内；最新结果是模型刚请求的。
 */
function applyTotalResultBudget(messages: AgentMessage[], totalChars: number | undefined): void {
  if (totalChars === undefined) return;
  let total = messages.reduce((sum, message) => sum + (typeof message.content === "string" ? message.content.length : 0), 0);
  for (const message of messages) {
    if (total <= totalChars) return;
    const content = typeof message.content === "string" ? message.content : "";
    if (content.length <= 240) continue;
    const excess = total - totalChars;
    const keep = Math.max(200, content.length - excess - 40);
    const truncated = truncateResult(content, keep);
    message.content = truncated.content;
    total -= content.length - truncated.content.length;
  }
}

/** A result this short or shorter is never cut by the transcript budget. 这么短或更短的结果从不被对话记录预算裁剪。 */
const UNCUT_RESULT_CHARS = 240;
/** The least text a cut leaves in a result, so the model can still see what it was. 裁剪后在结果里至少保留的文本，使模型仍能看出它是什么。 */
const KEPT_RESULT_CHARS = 200;

/**
 * The marker a cut writes between the head and the tail of a result, and the
 * number of the tool's characters it says are not shown.
 * 裁剪在结果的头与尾之间写下的标记，以及它声明的工具输出中未显示的字符数。
 */
const RESULT_MARKER = /\n\.\.\. \[(\d+) characters truncated\] \.\.\.\n/;

/**
 * Monotonically replaces stale tool text with fixed re-call stubs and removes
 * old screenshots beyond `keepImages`. Messages that were already stubbed or
 * stripped carry markers in `prunedToolCallIds` so they are NEVER rewritten
 * again (byte-stable prefixes for KV cache). Never mutates input objects.
 * 单调地把过期工具文本替换为固定可重查占位说明、移除多余旧截图：已经替换过的工具调用 id
 * 记录在集合里绝不再改，保证前缀逐字稳定，且不修改入参原对象。
 */
function applyStaleToolPrune(
  messages: AgentMessage[],
  options: AgentToolResultBudget["staleToolPrune"] | undefined,
  tools: readonly AgentToolSpec[],
  prunedIds: Set<string>,
  setRemovedImageIds: (ids: Set<string>) => void,
): void {
  if (options === undefined) return;
  const keepRecent = Math.max(0, Math.floor(options.keepRecent ?? 4));
  const keepImages = Math.max(0, Math.floor(options.keepImages ?? 2));
  const minChars = Math.max(80, Math.floor(options.minChars ?? 600));
  void tools;

  const callById = new Map<string, { name: string; arguments: string }>();
  for (const m of messages) {
    if (m.role === "assistant") {
      for (const c of m.toolCalls ?? []) callById.set(c.id, { name: c.name, arguments: c.arguments });
    }
  }

  const toolIdx: number[] = [];
  const imageToolIdx: number[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i]!;
    if (m.role !== "tool") continue;
    toolIdx.push(i);
    if (Array.isArray(m.content) && m.content.some((p) => p.type === "image_url")) imageToolIdx.push(i);
  }

  // Step 1 (runs first): drop screenshots older than keepImages once and never touch them again.
  // 第一步（先执行）：移除早于 keepImages 的截图并记录 id，此后绝不再改这条消息。
  const keepImageFrom = Math.max(0, imageToolIdx.length - keepImages);
  const removedImageIds = new Set<string>();
  for (let k = 0; k < imageToolIdx.length; k += 1) {
    if (k >= keepImageFrom) break;
    const idx = imageToolIdx[k]!;
    const m = messages[idx]!;
    if (m.role !== "tool" || !m.toolCallId || !Array.isArray(m.content)) continue;
    if (!m.content.some((p) => p.type === "image_url")) continue;
    removedImageIds.add(m.toolCallId);
    if (prunedIds.has(m.toolCallId)) {
      // Already a pure string stub with no images.
      // 已是纯文本占位符，只去掉多余图片即可。
      const txt = m.content.filter((p) => p.type === "text").map((p) => (p.type === "text" ? p.text : "")).join("\n");
      messages[idx] = { ...m, content: txt };
      continue;
    }
    const keptText = m.content
      .filter((part) => part.type === "text")
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("\n");
    const stripped = `${keptText.length > 0 ? keptText : "[Tool image result]"}\n[Screenshot removed; call tool again if current pixels are needed.]`;
    messages[idx] = { ...m, content: stripped };
  }

  // Step 2: replace stale bulk text results with compact stubs. Once written,
  // prunedIds ensures the stub string is never touched again (cache-stable).
  // 第二步：把旧的大段工具文本替换为紧凑占位符；写入后凭 prunedIds 绝不再改动（缓存前缀稳定）。
  const keepTextFrom = Math.max(0, toolIdx.length - keepRecent);
  for (let k = 0; k < toolIdx.length; k += 1) {
    if (k >= keepTextFrom) break;
    const idx = toolIdx[k]!;
    const m = messages[idx]!;
    if (m.role !== "tool" || !m.toolCallId || prunedIds.has(m.toolCallId)) continue;
    const rawText = Array.isArray(m.content)
      ? m.content.filter((p) => p.type === "text").map((p) => (p.type === "text" ? p.text : "")).join("\n")
      : (typeof m.content === "string" ? m.content : "");
    // A stripped screenshot note carries no bulk text anymore; leave it alone.
    // 已仅含截图移除说明的短消息无需再替换。
    if (!removedImageIds.has(m.toolCallId) && rawText.length < minChars) continue;
    if (removedImageIds.has(m.toolCallId) && rawText.length <= 120) continue;
    if (rawText.startsWith("Refused:") || rawText.startsWith("Permission denied")) continue;
    const call = callById.get(m.toolCallId);
    const argsBrief = (call?.arguments ?? "").replace(/\s+/g, " ").slice(0, 160);
    const origChars = removedImageIds.has(m.toolCallId) ? rawText.length + 2000 : rawText.length;
    void origChars;
    const stub = `[Cleared older tool result from ${call?.name ?? "tool"}(${argsBrief}); output omitted to save context. Call the tool again with these arguments if needed (original in turn ledger).]`;
    prunedIds.add(m.toolCallId);
    messages[idx] = { ...m, content: stub };
  }
  setRemovedImageIds(removedImageIds);
}

/**
 * Keep the tool-result text of the whole transcript within a budget by
 * cutting the oldest results first. The round budget (`totalChars`) sees one
 * batch, so a step that reads one file in each round grows with every round
 * while never crossing it; this budget is what stops that growth.
 *
 * Only the text of a tool result changes. The message is replaced rather than
 * edited, so an object the caller passed in keeps its content. An image in a
 * result is neither counted nor removed.
 *
 * 通过优先裁剪最旧的结果，把整段对话记录中的工具结果文本保持在预算内。回合预算（`totalChars`）
 * 只看一组调用，所以每轮读一个文件的步骤每轮都在增长，却从不越过它；止住这种增长的是这项预算。
 *
 * 只有工具结果的文本会变化。消息是被替换而不是被编辑，因此调用方传入的对象保留其内容。结果里的
 * 图片既不计数也不移除。
 */
function applyTranscriptResultBudget(messages: AgentMessage[], totalChars: number | undefined): void {
  if (totalChars === undefined) return;
  let total = 0;
  for (const message of messages) total += toolResultText(message)?.length ?? 0;
  for (let index = 0; index < messages.length && total > totalChars; index += 1) {
    const message = messages[index]!;
    const text = toolResultText(message);
    if (text === undefined || text.length <= UNCUT_RESULT_CHARS) continue;
    // 40 more than the excess go, so that the marker itself fits the budget.
    // 比超出部分再多裁 40 个字符，使标记本身也放得进预算。
    const cut = cutToolResult(text, Math.max(KEPT_RESULT_CHARS, text.length - (total - totalChars) - 40));
    if (cut === text) continue;
    total -= text.length - cut.length;
    messages[index] = { ...message, content: replaceToolResultText(message, cut) };
  }
}

/** The text of a tool result: its string content, or its first text part. 工具结果的文本：字符串内容，或第一个文本片段。 */
function toolResultText(message: AgentMessage): string | undefined {
  if (message.role !== "tool") return undefined;
  if (typeof message.content === "string") return message.content;
  const part = Array.isArray(message.content) ? message.content.find((candidate) => candidate.type === "text") : undefined;
  return part?.type === "text" ? part.text : undefined;
}

/**
 * The same message with the text of its first text part replaced; every
 * other part, image or text, is kept as it is.
 * 同一条消息，其第一个文本片段的文字已替换；其余片段——图片或文本——都原样保留。
 */
function replaceToolResultText(message: AgentMessage, text: string): AgentMessage["content"] {
  if (typeof message.content === "string") return text;
  if (!Array.isArray(message.content)) return message.content;
  let replaced = false;
  return message.content.map((part) => {
    if (replaced || part.type !== "text") return part;
    replaced = true;
    return { ...part, text };
  });
}

/**
 * Keep the head and the tail of a result's text and name what is not shown.
 *
 * The count is the tool's own characters that are missing, not only those
 * this cut removed: a result can be cut once by `perResultChars` and again
 * on each later round, and a marker that named only the last cut would call
 * a result missing 376 of its 800 characters "300 characters truncated". A
 * marker in the text counts only where this loop leaves one, at the exact
 * middle; a tool that returns this repository's own test files carries the
 * words and no such position.
 *
 * 保留结果文本的头与尾，并写明哪些内容没有显示。
 *
 * 计数是工具输出中缺失的字符数，而不只是这一次裁掉的：一条结果可以先被 `perResultChars` 裁一次，
 * 之后每轮再被裁，而只写明最后一次裁剪的标记会把一条缺了 376 个字符（原为 800 个）的结果说成
 * "裁掉了 300 个字符"。文本中的标记只有在循环留下的位置（正中间）才算数；返回本仓库自己测试
 * 文件的工具会带着这些字样，却没有这个位置。
 */
function cutToolResult(text: string, keep: number): string {
  const found = RESULT_MARKER.exec(text);
  const marker = found !== null && found.index === Math.ceil((text.length - found[0].length) / 2) ? found : null;
  const missing = marker === null ? 0 : Number(marker[1]);
  const shown = text.length - (marker === null ? 0 : marker[0].length);
  if (shown <= keep) return text;
  return `${text.slice(0, Math.ceil(keep / 2))}\n... [${missing + shown - keep} characters truncated] ...\n${text.slice(text.length - Math.floor(keep / 2))}`;
}

/**
 * Failures repeat by tool and result; successes also include canonical arguments.
 * This preserves distinct successful calls while catching reworded refusals.
 * 失败按工具和结果判重；成功还包括规范化参数。
 * 这既保留不同的成功调用，也能发现参数改写后的重复拒绝。
 */
function callFingerprint(call: AgentToolCall, result: AgentMessage | undefined, isFailure: boolean): string {
  const text = result === undefined ? "" : messageText(result);
  const failureText = result !== undefined && Array.isArray(result.content)
    ? result.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n")
    : text;
  // Screenshots are observations too: two clicks on different tabs return the
  // same text ("Clicked.") with different images. Hash image payloads so new
  // visual states count as progress while truly unchanged screens do not.
  // 截图同样是观察结果：点击不同标签页可能返回同样的文字却不同的截图。对图片负载做哈希，
  // 让新画面算作进展，而画面真正未变时才判为重复。
  const imageFingerprints: string[] = result !== undefined && Array.isArray(result.content)
    ? result.content.filter((part) => part.type === "image_url").map((part) => imageDigest(part.image_url.url))
    : [];
  return isFailure
    ? JSON.stringify(["failure", call.name, failureText])
    : JSON.stringify(["success", call.name, canonicalArguments(call.arguments), text, imageFingerprints]);
}

/** Deterministic FNV-1a digest over a data URL; bounded cost, zero allocation. 对 data URL 计算确定性的 FNV-1a 摘要，开销小且不分配额外内存。 */
function imageDigest(url: string): string {
  const start = url.indexOf(",") + 1;
  let hash = 0x811c9dc5;
  for (let index = start; index < url.length; index += 1) {
    hash ^= url.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${url.length}:${(hash >>> 0).toString(16)}`;
}

function isFailureText(text: string): boolean {
  if (text.startsWith("Error")) return true;
  try {
    const value: unknown = JSON.parse(text);
    if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
    const object = value as Record<string, unknown>;
    return object.accepted === false || "error" in object;
  } catch {
    return false;
  }
}

function canonicalArguments(raw: string): string {
  const text = raw.trim();
  if (text.length === 0) return "";
  try {
    return stableStringify(JSON.parse(text));
  } catch {
    return text;
  }
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? String(value);
}

function messageText(message: AgentMessage): string {
  if (typeof message.content === "string") return message.content;
  if (message.content === null) return "";
  return message.content.map((part) => (part.type === "text" ? part.text : `[image ${part.image_url.url.slice(0, 120)}]`)).join("\n");
}

async function executeOne(input: {
  options: AgentLoopOptions;
  tools: AgentToolSpec[];
  call: AgentToolCall;
  round: number;
}): Promise<{ message: AgentMessage; isFailure: boolean }> {
  const { options, tools, call, round } = input;
  const tool = tools.find((candidate) => candidate.name === call.name);
  const startedAt = Date.now();
  await emit(options, { type: "tool_started", round, toolCallId: call.id, tool: call.name, arguments: call.arguments });
  if (tool === undefined) {
    return toolMessage(call.id, `No tool named ${call.name} is available.`, true, options, round, call, Date.now() - startedAt, false);
  }

  let request: AgentToolRequest;
  try {
    request = {
      round,
      tool,
      call,
      input: parseArguments(call.arguments),
      ...(options.conversationId === undefined ? {} : { conversationId: options.conversationId }),
    };
  } catch (error: unknown) {
    // A malformed call is a tool result, not a dead turn: the model can correct
    // it on the next round.
    // 格式错误的调用是一条工具结果，而不是死掉的回合：模型可以在下一轮纠正。
    const message = error instanceof Error ? error.message : String(error);
    return toolMessage(call.id, `Tool ${call.name} failed: ${message}`, true, options, round, call, Date.now() - startedAt, false);
  }
  let decision: AgentToolDecision;
  try {
    decision = await decideTool(options, request);
  } catch (error: unknown) {
    decision = {
      behavior: "deny",
      reason: `Authorization failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (decision.behavior !== "allow") {
    await emit(options, {
      type: "tool_decision",
      round,
      toolCallId: call.id,
      tool: call.name,
      behavior: "deny",
      reason: decision.reason,
    });
    return toolMessage(call.id, `Refused: ${decision.reason}`, true, options, round, call, Date.now() - startedAt, false, true);
  }
  request = { ...request, ...(decision.updatedInput === undefined ? {} : { input: decision.updatedInput }) };
  await emit(options, {
    type: "tool_decision",
    round,
    toolCallId: call.id,
    tool: call.name,
    behavior: "allow",
    ...(decision.reason === undefined ? {} : { reason: decision.reason }),
  });

  const controller = new AbortController();
  const abort = (): void => controller.abort(options.signal?.reason);
  if (options.signal?.aborted === true) abort();
  else options.signal?.addEventListener("abort", abort, { once: true });
  try {
    const result = await tool.run(request.input, { toolCallId: call.id, signal: controller.signal });
    const { content, truncated } = truncateResult(result.content, options.toolResultBudget?.perResultChars);
    const isError = result.isError === true;
    try {
      await options.hooks?.postToolUse?.({
        ...request,
        result,
        isError,
        durationMs: Date.now() - startedAt,
      });
    } catch {
      // A post-hook is telemetry; it cannot turn a successful tool into a failure.
      // 后置 Hook 是遥测；它不能把成功的工具变成失败。
    }
    return toolMessage(call.id, content, isError, options, round, call, Date.now() - startedAt, truncated, false, result.images ?? [], result.content);
  } catch (error: unknown) {
    const message = isAborted(controller.signal)
      ? "Tool call cancelled."
      : `Tool ${call.name} failed: ${error instanceof Error ? error.message : String(error)}`;
    return toolMessage(call.id, message, true, options, round, call, Date.now() - startedAt, false);
  } finally {
    options.signal?.removeEventListener("abort", abort);
  }
}

/**
 * Combine pre-hook and authorization decisions: deny beats ask beats allow.
 * Among allowing sources the last `updatedInput` wins.
 *
 * The PreToolUse hook runs first. When it rewrites the input, the authorization
 * check is called on the rewritten request, not the original one: a hook may
 * only narrow a call, so a rewrite from an allowed path to one outside the
 * write scope (or into a protected path) must be refused by the same check
 * that would have refused it without the hook.
 * 合并前置 Hook 与授权决定：deny 胜过 ask，ask 胜过 allow；允许来源中最后一个
 * `updatedInput` 生效。
 *
 * PreToolUse Hook 先运行。它改写输入时，授权检查针对改写后的请求调用，而不是原请求：
 * Hook 只能收紧调用，因此从允许路径改写到写范围之外（或受保护路径）时，必须被同一条
 * 授权检查拒绝——即便没有 Hook 也不会放行。
 */
async function decideTool(options: AgentLoopOptions, request: AgentToolRequest): Promise<AgentToolDecision> {
  const decisions: AgentToolDecision[] = [];
  let effectiveRequest = request;
  if (options.hooks?.preToolUse !== undefined) {
    try {
      const hook = await options.hooks.preToolUse(request);
      if (hook !== undefined) {
        decisions.push(hook);
        if (hook.behavior === "allow" && hook.updatedInput !== undefined) {
          effectiveRequest = { ...request, input: hook.updatedInput };
        }
      }
    } catch (error: unknown) {
      decisions.push({
        behavior: "deny",
        reason: `PreToolUse hook failed: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }
  if (options.authorize !== undefined) {
    try {
      decisions.push(await options.authorize(effectiveRequest));
    } catch (error: unknown) {
      decisions.push({
        behavior: "deny",
        reason: `Authorization failed: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }
  const denied = decisions.find((decision) => decision.behavior === "deny");
  if (denied !== undefined) return denied;
  const withInput = [...decisions]
    .reverse()
    .find((decision): decision is Extract<AgentToolDecision, { behavior: "allow" }> =>
      decision.behavior === "allow" && decision.updatedInput !== undefined);
  const asked = decisions.find((decision) => decision.behavior === "ask");
  if (asked !== undefined) {
    let approved = false;
    if (options.requestApproval !== undefined) {
      try {
        approved = await options.requestApproval({ ...effectiveRequest, reason: asked.reason });
      } catch {
        approved = false;
      }
    }
    if (!approved) return { behavior: "deny", reason: `Approval was not granted: ${asked.reason}` };
    return {
      behavior: "allow",
      reason: `Approved: ${asked.reason}`,
      ...(withInput === undefined ? {} : { updatedInput: withInput.updatedInput }),
    };
  }
  return withInput === undefined ? { behavior: "allow" } : withInput;
}

async function toolMessage(
  toolCallId: string,
  content: string,
  isError: boolean,
  options: AgentLoopOptions,
  round: number,
  call: AgentToolCall,
  durationMs: number,
  truncated: boolean,
  denied = false,
  images: ReadonlyArray<{ mimeType: string; data: string }> = [],
  failureText = content,
): Promise<{ message: AgentMessage; isFailure: boolean }> {
  await emit(options, {
    type: "tool_completed",
    round,
    toolCallId,
    tool: call.name,
    isError,
    durationMs,
    truncated,
    ...(denied ? { denied: true } : {}),
  });
  // Images travel as content parts on the same tool message: the provider sees
  // one tool result that is text plus pictures, not two messages.
  // 图片作为同一条工具消息的内容片段传递：Provider 看到一条"文字 + 图片"的工具结果，而不是两条消息。
  const parts: AgentContentPart[] = [{ type: "text", text: content }];
  for (const image of images) {
    parts.push({ type: "image_url", image_url: { url: `data:${image.mimeType};base64,${image.data}` } });
  }
  return {
    message: { role: "tool", toolCallId, content: images.length === 0 ? content : parts },
    isFailure: isError || isFailureText(failureText),
  };
}

function synthetic(call: AgentToolCall, content: string): AgentMessage {
  return { role: "tool", toolCallId: call.id, content };
}

function appendSyntheticResults(messages: AgentMessage[], calls: AgentToolCall[], content: string): void {
  for (const call of calls) messages.push(synthetic(call, content));
}

function isSafe(tools: AgentToolSpec[], call: AgentToolCall): boolean {
  const tool = tools.find((candidate) => candidate.name === call.name);
  if (tool === undefined) return false;
  if (tool.isParallelSafe !== undefined) {
    try {
      return tool.isParallelSafe(parseArguments(call.arguments)) === true;
    } catch {
      return false;
    }
  }
  return tool.parallelSafe === true;
}

/**
 * Keep a tool result within its character budget by truncating the middle, so
 * both the head (what was asked) and the tail (the error or result) survive.
 * 通过截断中间把工具结果保持在字符预算内，保留头部（请求了什么）与尾部（错误或结果）。
 */
export function truncateResult(content: string, limit = 8_000): { content: string; truncated: boolean } {
  if (content.length <= limit) return { content, truncated: false };
  const keep = Math.max(0, limit - 40);
  const head = Math.ceil(keep / 2);
  const tail = Math.floor(keep / 2);
  return {
    content: `${content.slice(0, head)}\n... [${content.length - keep} characters truncated] ...\n${content.slice(content.length - tail)}`,
    truncated: true,
  };
}

/**
 * The default retry predicate: retry transport-shaped failures, rate limits,
 * and server errors; never retry an abort or a client error.
 * 默认重试判定：重试传输层失败、限流与服务端错误；绝不对 abort 或客户端错误重试。
 */
export function isRetryableModelError(error: unknown): boolean {
  // A user or shutdown abort is final; a timeout is not. `AbortSignal.timeout()`
  // rejects with a DOMException whose name is `TimeoutError`, which is a
  // different class from `AbortError` — treating them alike meant every
  // timed-out request failed on the first attempt.
  // 用户或关停的 abort 是终局；超时不是。`AbortSignal.timeout()` 以 `TimeoutError` 名称的
  // DOMException 拒绝，与 `AbortError` 不是同一类——把它们等同起来，让每次超时都在第一次尝试
  // 就失败。
  if (error instanceof Error && error.name === "AbortError") return false;
  if (typeof error === "object" && error !== null && (error as { name?: unknown }).name === "TimeoutError") return true;
  const status = typeof error === "object" && error !== null && "status" in error
    ? Number((error as { status: unknown }).status)
    : undefined;
  if (status !== undefined && Number.isFinite(status)) {
    return status === 408 || status === 409 || status === 429 || status >= 500;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /\b(408|409|429|5\d\d)\b|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|timed? ?out|timeout/i.test(message);
}

async function completeWithRetry(
  options: AgentLoopOptions,
  messages: AgentMessage[],
  tools: AgentToolSpec[],
): Promise<AgentModelResponse> {
  const policy = options.retry ?? {};
  const maxAttempts = Math.max(1, policy.maxAttempts ?? 3);
  const baseDelay = Math.max(0, policy.baseDelayMs ?? 250);
  const maxDelay = Math.max(baseDelay, policy.maxDelayMs ?? 4_000);
  const retryable = policy.isRetryable ?? isRetryableModelError;
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (isAborted(options.signal)) throw new Error("The turn was cancelled.");
    try {
      return await options.model.complete({
        messages,
        tools,
        signal: options.signal ?? new AbortController().signal,
        ...(options.onDelta === undefined ? {} : { onDelta: safeDelta(options.onDelta) }),
      });
    } catch (error: unknown) {
      lastError = error;
      if (attempt >= maxAttempts || !retryable(error) || isAborted(options.signal)) throw error;
      const delay = Math.min(maxDelay, baseDelay * 2 ** (attempt - 1));
      await sleep(delay, options.signal);
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

function safeDelta(sink: (delta: string) => void): (delta: string) => void {
  return (delta) => {
    try {
      sink(delta);
    } catch {
      // A broken UI sink must not lose the reply. 断开的下游不能丢回复。
    }
  };
}

async function compactIfNeeded(
  options: AgentLoopOptions,
  messages: AgentMessage[],
  round: number,
  afterCompaction?: () => void,
): Promise<boolean> {
  if (options.compact === undefined || options.compactThresholdTokens === undefined) return true;
  const estimate = options.estimateTokens ?? ((current: AgentMessage[]) => estimateMessages(current, options.tools));
  const tokens = estimate(messages);
  if (tokens < options.compactThresholdTokens) return true;
  const before = messages.length;
  const next = await options.compact(messages, { round, estimatedTokens: tokens });
  messages.splice(0, messages.length, ...next);
  afterCompaction?.();
  const after = estimate(messages);
  await emit(options, { type: "compaction", round, estimatedTokens: tokens, before, after: messages.length, afterTokens: after });
  // A compaction that removes no tokens is reported, not repeated forever: two
  // consecutive no-ops mean the tail alone is over the threshold, and running
  // again would journal the same useless record every round.
  // 没有减少 token 的压缩会被报告，而不是无限重复：连续两次无效说明仅尾部就超过阈值，
  // 再跑只会在每轮记下同一条无用的记录。
  return after < tokens;
}

/** A rough fallback estimate: four characters per token. 粗略回退估算：每 token 四个字符。 */
/**
 * Estimate the tokens a transcript costs.
 *
 * Delegates to `token-estimate.ts`, which calibrates against the provider's own
 * `usage.prompt_tokens`: a fixed character ratio is wrong for every model whose
 * tokenizer differs, and measured on this machine the same Chinese sentence
 * costs 30% more on one model than another, while code costs twice what Latin
 * prose does per token.
 * 估算转录消耗的 token。
 *
 * 委托给 `token-estimate.ts`，它按 Provider 自己的 `usage.prompt_tokens` 标定：对任何
 * tokenizer 不同的模型，固定的字符比例都是错的；在本机实测，同一句中文在某个模型上贵 30%，
 * 而代码每 token 的字符数只有拉丁散文的一半。
 */
export function estimateMessages(
  messages: readonly AgentMessage[],
  tools: readonly AgentToolSpec[] = [],
  calibrator?: TokenCalibrator,
): number {
  return estimateTokens(messages, tools, calibrator).tokens;
}

/**
 * Parse the model's tool arguments, refusing a call whose JSON is unusable.
 *
 * Returning `{}` for malformed or non-object JSON ran the tool with no
 * arguments: a truncated `{"path": "src/a` became a call with no path, and a
 * path tool then either refused for the wrong reason or, worse, ran against
 * its default. A malformed call is a tool error the model can correct.
 * 解析模型的工具参数，拒绝 JSON 不可用的调用。
 *
 * 对格式错误或非对象 JSON 返回 `{}` 会在无参数下运行工具：被截断的 `{"path": "src/a` 变成
 * 一次没有路径的调用，而路径工具随后要么以错误的原因拒绝，要么更糟——按默认值执行。格式错误的
 * 调用是模型可以纠正的工具错误。
 */
function parseArguments(source: string): Record<string, unknown> {
  if (source.trim().length === 0) return {};
  const parsed: unknown = JSON.parse(source);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`The tool arguments must be a JSON object, not ${Array.isArray(parsed) ? "an array" : typeof parsed}.`);
  }
  return parsed as Record<string, unknown>;
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function exceedsDuration(limitMs: number | undefined, startedAt: number): boolean {
  return limitMs !== undefined && Date.now() - startedAt >= limitMs;
}

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    const abort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    if (signal?.aborted === true) abort();
    else signal?.addEventListener("abort", abort, { once: true });
  });
}

async function emit(options: AgentLoopOptions, event: AgentLoopEvent): Promise<void> {
  try {
    await options.onEvent?.(event);
  } catch {
    // Telemetry must not stop the turn. 遥测不能停止回合。
  }
}

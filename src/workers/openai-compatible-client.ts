/**
 * A provider client for the native worker, speaking the OpenAI-compatible
 * chat-completions protocol so it works with a local gateway, an OpenAI key, or
 * any endpoint that implements the same shape.
 *
 * It is a single model call, not a loop: the shared agent kernel owns the
 * rounds, budgets, abort, and tool scheduling. The tool boundary (which tools
 * exist, which call is allowed) is decided by NativeAgentWorker before a call
 * reaches this file.
 *
 * 原生 Worker 的 Provider 客户端，使用 OpenAI 兼容的 chat-completions 协议，因此可对接本地
 * 网关、OpenAI 密钥，或任何实现同样形状的端点。
 *
 * 它只做一次模型调用，不拥有循环：回合、预算、abort 与工具调度都由共享 Agent 内核负责。
 * 工具边界（有哪些工具、哪次调用被允许）在本文件之前已由 NativeAgentWorker 判定。
 */
import type {
  AgentContentPart,
  AgentMessage,
  AgentModel,
  AgentModelRequest,
  AgentModelResponse,
} from "../agent/loop.ts";
import { toProviderToolName } from "../agent/loop.ts";
import type { ModelUsage } from "../core/contracts.ts";

export interface OpenAiCompatibleClientOptions {
  /** Base URL without a trailing /v1, e.g. http://127.0.0.1:3425. 不带结尾 /v1 的基础地址。 */
  baseUrl: string;
  model: string;
  apiKey?: string;
  /** One completion's output cap; the shared loop owns the rounds. 单次补全的输出上限；回合由共享内核拥有。 */
  maxTokens?: number;
  /**
   * Reasoning effort for providers that offer it. The gateway reports the
   * levels each model accepts; `none` to `max`. Omitted means provider default.
   * 支持它的 Provider 的推理强度。网关会报告每个模型接受的档位，从 `none` 到 `max`。省略即 Provider 默认。
   */
  reasoningEffort?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  /** Optional dynamic reasoning-effort resolver (e.g. budget-gated adaptive escalation). 动态推理强度解析器（如预算门控的自适应升级）。 */
  effortResolver?: () => string | undefined;
}

interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | AgentContentPart[] | null;
  reasoning_content?: string;
  tool_call_id?: string;
  tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }>;
}

export class OpenAiCompatibleClient implements AgentModel {
  readonly #options: OpenAiCompatibleClientOptions;
  readonly #fetch: typeof fetch;

  constructor(options: OpenAiCompatibleClientOptions) {
    this.#options = options;
    this.#fetch = options.fetchImpl ?? fetch;
  }

  get modelId(): string { return this.#options.model; }

  async complete(input: AgentModelRequest): Promise<AgentModelResponse> {
    if (input.signal.aborted) throw new Error("Native worker was cancelled.");
    const timeout = sleepAwareTimeout(this.#options.timeoutMs ?? 120_000);
    const signal = AbortSignal.any([input.signal, timeout.signal]);
    try {
      const response = await this.#fetch(`${this.#options.baseUrl.replace(/\/$/, "")}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(this.#options.apiKey === undefined ? {} : { authorization: `Bearer ${this.#options.apiKey}` }),
        },
        body: JSON.stringify({
          model: this.#options.model,
          messages: toChatMessages(input.messages),
          ...(input.tools.length === 0
            ? {}
            : {
              tools: input.tools.map((tool) => ({
                type: "function" as const,
                function: {
                  // Providers reject names outside [a-zA-Z0-9_-]; the call is
                  // mapped back below before the loop resolves the tool.
                  // Provider 拒绝 [a-zA-Z0-9_-] 之外的名字；循环解析工具前会映射回来。
                  name: toProviderToolName(tool.name),
                  description: tool.description,
                  parameters: tool.parameters ?? { type: "object", properties: {}, additionalProperties: true },
                },
              })),
            }),
          ...(this.#options.maxTokens === undefined ? {} : { max_tokens: this.#options.maxTokens }),
          ...(() => {
            const effort = this.#options.effortResolver?.() ?? this.#options.reasoningEffort;
            return effort === undefined ? {} : { reasoning_effort: effort };
          })(),
          stream: false,
        }),
        signal,
      });
      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        throw Object.assign(
          new Error(`The provider answered ${response.status}: ${detail.slice(0, 300)}`),
          { status: response.status },
        );
      }
      const body = await response.json() as {
        choices?: Array<{
          message?: {
            content?: string | null;
            reasoning_content?: unknown;
            tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
          };
          finish_reason?: string | null;
        }>;
        usage?: unknown;
      };
      const message = body.choices?.[0]?.message;
      const finishReason = typeof body.choices?.[0]?.finish_reason === "string" ? body.choices[0].finish_reason : undefined;
      if (message === undefined) throw new Error("The provider returned no message.");
      const content = message.content ?? null;
      if (typeof content === "string" && content.length > 0) input.onDelta?.(content);
      const byProviderName = new Map(input.tools.map((tool) => [toProviderToolName(tool.name), tool.name]));
      const toolCalls = (message.tool_calls ?? []).map((call, index) => ({
        id: typeof call.id === "string" && call.id.length > 0 ? call.id : `call-${index + 1}`,
        name: byProviderName.get(call.function?.name ?? "") ?? call.function?.name ?? "",
        arguments: call.function?.arguments ?? "{}",
      }));
      const usage = parseUsage(body.usage);
      return {
        content,
        toolCalls,
        ...(typeof message.reasoning_content === "string" ? { reasoningContent: message.reasoning_content } : {}),
        ...(finishReason === undefined ? {} : { finishReason }),
        ...(usage === undefined ? {} : { usage }),
      };
    } finally {
      timeout.dispose();
    }
  }
}

/**
 * A request timeout that does not fire across a machine sleep.
 *
 * `AbortSignal.timeout(ms)` counts wall-clock time, so a request that was in
 * flight when the laptop closed its lid aborts on wake even though the
 * provider never had a chance to answer. This timer checks how much real time
 * passed when it fires: a gap far larger than the timeout means the machine
 * slept, so it starts another full interval instead of aborting. A genuinely
 * slow request fires at about `ms` and is aborted as before.
 * 不会被机器休眠触发的请求超时。
 *
 * `AbortSignal.timeout(ms)` 按墙钟计时，因此合盖时仍在进行的请求会在唤醒时被中止，尽管
 * Provider 根本没有机会回答。这个定时器触发时检查实际经过的时间：远大于超时的间隔意味着
 * 机器休眠过，于是重新开始一个完整间隔而不是中止。真正缓慢的请求会在约 `ms` 时触发并照旧中止。
 */
function sleepAwareTimeout(ms: number): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  const slackMs = Math.max(60_000, Math.floor(ms / 2));
  let timer: NodeJS.Timeout | undefined;
  const arm = (): void => {
    const armedAt = Date.now();
    timer = setTimeout(() => {
      if (Date.now() - armedAt > ms + slackMs) {
        arm();
        return;
      }
      controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
    }, ms);
    timer.unref?.();
  };
  arm();
  return {
    signal: controller.signal,
    dispose: () => {
      if (timer !== undefined) clearTimeout(timer);
    },
  };
}

/** Convert provider-neutral messages into the OpenAI chat shape. 把 Provider 无关的消息转成 OpenAI chat 形状。 */
function toChatMessages(messages: readonly AgentMessage[]): ChatMessage[] {
  return messages.map((message) => {
    if (message.role === "tool") {
      // A tool result may be text plus images. Flattening non-string content to
      // "" is what silently dropped every screenshot before this.
      // 工具结果可以是文字加图片；把非字符串内容压成 "" 正是此前静默丢弃每张截图的原因。
      const content = typeof message.content === "string"
        ? message.content
        : (message.content ?? []).map((part) => part.type === "text"
          ? { type: "text" as const, text: part.text }
          : { type: "image_url" as const, image_url: part.image_url });
      return {
        role: "tool",
        tool_call_id: message.toolCallId ?? "",
        content,
      };
    }
    if (message.role === "assistant") {
      return {
        role: "assistant",
        content: typeof message.content === "string" ? message.content : null,
        ...(message.reasoningContent === undefined ? {} : { reasoning_content: message.reasoningContent }),
        ...(message.toolCalls === undefined
          ? {}
          : {
            tool_calls: message.toolCalls.map((call) => ({
              id: call.id,
              type: "function" as const,
              // A tool named for humans (`playwright.browser_navigate`,
              // `Skill(release-notes)`) is sent to the provider sanitized; only
              // the loop's internal name keeps the dot. Sending the real name
              // back in an assistant tool call made the provider reject the
              // whole next request with a name-pattern 400.
              // 给人看的工具名（`playwright.browser_navigate`、`Skill(...)`）发给 Provider 时要
              // 清洗；只有循环内部名保留点号。把真实名放回 assistant 工具调用会让 Provider 以
              // 名称模式 400 拒绝整个下一次请求。
              function: { name: toProviderToolName(call.name), arguments: call.arguments },
            })),
          }),
      };
    }
    if (message.role === "user") {
      return {
        role: "user",
        content: Array.isArray(message.content)
          ? message.content.map((part) => part.type === "text"
            ? { type: "text" as const, text: part.text }
            : { type: "image_url" as const, image_url: part.image_url })
          : message.content ?? "",
      };
    }
    return { role: "system", content: typeof message.content === "string" ? message.content : "" };
  });
}

/**
 * Reads the usage block in both the OpenAI shape (`prompt_tokens`) and the
 * Anthropic-style shape (`input_tokens`), including cache counters. Missing
 * numbers stay absent; a provider that reports nothing must not look free.
 * 同时读取 OpenAI 形状（`prompt_tokens`）与 Anthropic 风格（`input_tokens`）的 usage，
 * 包括缓存计数。缺失的数字保持缺省；不报告用量的 Provider 不能被看成免费。
 */
export function parseUsage(value: unknown): ModelUsage | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  const details = typeof record.prompt_tokens_details === "object" && record.prompt_tokens_details !== null
    ? record.prompt_tokens_details as Record<string, unknown>
    : {};
  const input = asCount(record.prompt_tokens) ?? asCount(record.input_tokens);
  const output = asCount(record.completion_tokens) ?? asCount(record.output_tokens);
  const total = asCount(record.total_tokens);
  const cached = asCount(details.cached_tokens) ?? asCount(record.cache_read_input_tokens) ?? asCount(record.prompt_cache_hit_tokens);
  const usage: ModelUsage = {
    ...(input === undefined ? {} : { inputTokens: input }),
    ...(output === undefined ? {} : { outputTokens: output }),
    ...(total === undefined ? {} : { totalTokens: total }),
    ...(cached === undefined ? {} : { cachedInputTokens: cached }),
  };
  return Object.keys(usage).length === 0 ? undefined : usage;
}

function asCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** Re-exported for callers that build the worker prompt directly. 重新导出，供直接构建 Worker Prompt 的调用方使用。 */
export { systemPrompt } from "./native-worker-prompt.ts";

/** Parse the model's tool arguments; prose or a non-object becomes {}. 解析模型的工具参数；散文或非对象变为 {}。 */
export function parseArguments(source: string): Record<string, unknown> {
  if (source.trim().length === 0) return {};
  try {
    const parsed = JSON.parse(source) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

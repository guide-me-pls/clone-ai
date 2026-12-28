/**
 * ChatGPT subscription client: speaks the OpenAI Responses API against the
 * Codex backend (`https://chatgpt.com/backend-api/codex/responses`) with the
 * OAuth token stored by `codex login`.
 *
 * ChatGPT 订阅客户端：使用 `codex login` 保存的 OAuth token，对 Codex 后端
 * （`https://chatgpt.com/backend-api/codex/responses`）说 OpenAI Responses 协议。
 */
import type {
  AgentContentPart,
  AgentMessage,
  AgentModel,
  AgentModelRequest,
  AgentModelResponse,
  AgentToolCall,
} from "../agent/loop.ts";
import { toProviderToolName } from "../agent/loop.ts";
import type { ModelUsage } from "../core/contracts.ts";
import { sleepAwareTimeout } from "../core/sleep-aware-timeout.ts";
import type { OAuthCredential } from "../integrations/oauth-credentials.ts";
import { readSseData } from "./sse-stream.ts";
import { SUBSCRIPTION_BASE_URLS, withSubscriptionCredential } from "./subscription-model.ts";

export interface ResponsesApiClientOptions {
  model: string;
  baseUrl?: string;
  effort?: string;
  maxTokens?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  home?: string;
  env?: NodeJS.ProcessEnv;
}

export class ResponsesApiClient implements AgentModel {
  readonly #options: ResponsesApiClientOptions;
  readonly #fetch: typeof fetch;

  constructor(options: ResponsesApiClientOptions) {
    this.#options = options;
    this.#fetch = options.fetchImpl ?? fetch;
  }

  get modelId(): string { return this.#options.model; }

  async complete(input: AgentModelRequest): Promise<AgentModelResponse> {
    if (input.signal.aborted) throw new Error("Native worker was cancelled.");
    const timeout = sleepAwareTimeout(this.#options.timeoutMs ?? 120_000);
    const signal = AbortSignal.any([input.signal, timeout.signal]);
    try {
      return await withSubscriptionCredential("codex", {
        ...(this.#options.home === undefined ? {} : { home: this.#options.home }),
        ...(this.#options.env === undefined ? {} : { env: this.#options.env }),
        fetchImpl: this.#fetch,
      }, (credential) => this.#request(input, credential, signal));
    } finally {
      timeout.dispose();
    }
  }

  async #request(
    input: AgentModelRequest,
    credential: OAuthCredential,
    signal: AbortSignal,
  ): Promise<AgentModelResponse> {
    const baseUrl = (this.#options.baseUrl ?? SUBSCRIPTION_BASE_URLS.codex).replace(/\/+$/, "");
    const { instructions, input: items } = responsesInput(input.messages);
    const tools = input.tools.map((tool) => ({
      type: "function" as const,
      name: toProviderToolName(tool.name),
      description: tool.description,
      parameters: tool.parameters ?? { type: "object", properties: {}, additionalProperties: true },
      strict: false,
    }));
    const effort = responsesEffort(this.#options.effort);
    const response = await this.#fetch(`${baseUrl}/responses`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "text/event-stream",
        authorization: `Bearer ${credential.accessToken}`,
        "openai-beta": "responses=experimental",
        originator: "codex_cli_rs",
        ...(credential.accountId === undefined ? {} : { "chatgpt-account-id": credential.accountId }),
      },
      body: JSON.stringify({
        model: this.#options.model,
        instructions,
        input: items,
        ...(tools.length === 0 ? {} : { tools, tool_choice: "auto", parallel_tool_calls: true }),
        ...(effort === undefined ? {} : { reasoning: { effort, summary: "auto" } }),
        store: false,
        stream: true,
        include: ["reasoning.encrypted_content"],
      }),
      signal,
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw Object.assign(
        new Error(`The ChatGPT backend answered ${response.status}: ${detail.slice(0, 300)}`),
        { status: response.status },
      );
    }
    const startedAt = Date.now();
    let content = "";
    let reasoning = "";
    let finishReason: string | undefined;
    let usage: ModelUsage | undefined;
    let firstTokenMs: number | undefined;
    const toolCalls: AgentToolCall[] = [];
    await readSseData(response, (data) => {
      if (data === "[DONE]") return;
      const event = asRecord(parseJson(data));
      if (event === undefined) return;
      const type = asString(event.type);
      if (type === "response.output_text.delta") {
        const delta = asString(event.delta);
        if (delta.length > 0) {
          firstTokenMs ??= Date.now() - startedAt;
          content += delta;
          try {
            input.onDelta?.(delta);
          } catch {
            // A broken sink must not lose the reply. 断开的下游不能丢回复。
          }
        }
        return;
      }
      if (type === "response.reasoning_summary_text.delta" || type === "response.reasoning_text.delta") {
        const delta = asString(event.delta);
        if (delta.length > 0) reasoning += delta;
        return;
      }
      if (type === "response.output_item.done") {
        const item = asRecord(event.item);
        if (item === undefined) return;
        const itemType = asString(item.type);
        if (itemType === "function_call") {
          toolCalls.push({
            id: asString(item.call_id) || asString(item.id) || `call-${toolCalls.length + 1}`,
            name: asString(item.name),
            arguments: asString(item.arguments) || "{}",
          });
        } else if (itemType === "message" && content.length === 0) {
          const text = messageText(item);
          if (text.length > 0) content = text;
        }
        return;
      }
      if (type === "response.completed" || type === "response.done") {
        const completed = asRecord(event.response);
        if (completed === undefined) return;
        usage = responsesUsage(completed.usage) ?? usage;
        if (asString(completed.status) === "incomplete") finishReason = "incomplete";
        return;
      }
      if (type === "response.failed" || type === "error") {
        const failed = asRecord(event.response);
        const errorRecord = asRecord(event.error) ?? asRecord(failed?.error);
        const message = asString(errorRecord?.message) || "The ChatGPT backend reported a failed response.";
        throw Object.assign(new Error(message), { status: 502 });
      }
    });
    const byProviderName = new Map(input.tools.map((tool) => [toProviderToolName(tool.name), tool.name]));
    const mappedCalls = toolCalls.map((call) => ({ ...call, name: byProviderName.get(call.name) ?? call.name }));
    return {
      content: content.length > 0 ? content : null,
      toolCalls: mappedCalls,
      ...(reasoning.length > 0 ? { reasoningContent: reasoning } : {}),
      finishReason: finishReason ?? (mappedCalls.length > 0 ? "tool_calls" : "stop"),
      ...(usage === undefined ? {} : { usage }),
      ...(firstTokenMs === undefined ? {} : { firstTokenMs }),
    };
  }
}

function responsesInput(messages: readonly AgentMessage[]): { instructions: string; input: unknown[] } {
  const instructions: string[] = [];
  const input: unknown[] = [];
  for (const message of messages) {
    if (message.role === "system") {
      const text = textOf(message.content);
      if (text.length > 0) instructions.push(text);
      continue;
    }
    if (message.role === "user") {
      input.push({ type: "message", role: "user", content: inputContent(message.content) });
      continue;
    }
    if (message.role === "assistant") {
      const text = textOf(message.content);
      if (text.length > 0) {
        input.push({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });
      }
      for (const call of message.toolCalls ?? []) {
        input.push({
          type: "function_call",
          call_id: call.id,
          name: toProviderToolName(call.name),
          arguments: call.arguments,
        });
      }
      continue;
    }
    if (message.role === "tool") {
      const output = typeof message.content === "string" ? message.content : inputContent(message.content);
      input.push({ type: "function_call_output", call_id: message.toolCallId ?? "", output });
    }
  }
  return { instructions: instructions.join("\n\n"), input };
}

function inputContent(content: string | AgentContentPart[] | null): unknown[] {
  if (typeof content === "string") return [{ type: "input_text", text: content }];
  return (content ?? []).map((part) => part.type === "text"
    ? { type: "input_text", text: part.text }
    : { type: "input_image", image_url: part.image_url.url });
}

function textOf(content: string | AgentContentPart[] | null): string {
  if (typeof content === "string") return content;
  return (content ?? []).map((part) => part.type === "text" ? part.text : "").join("");
}

function messageText(item: Record<string, unknown>): string {
  const content = Array.isArray(item.content) ? item.content : [];
  return content
    .map((part) => asRecord(part))
    .filter((part): part is Record<string, unknown> => part !== undefined)
    .map((part) => asString(part.text))
    .join("");
}

function responsesEffort(effort: string | undefined): string | undefined {
  if (effort === undefined) return undefined;
  const normalized = effort.trim().toLowerCase();
  if (normalized === "max" || normalized === "ultra" || normalized === "persistent") return "xhigh";
  if (["none", "minimal", "low", "medium", "high", "xhigh"].includes(normalized)) return normalized;
  return "medium";
}

function responsesUsage(value: unknown): ModelUsage | undefined {
  const record = asRecord(value);
  if (record === undefined) return undefined;
  const input = count(record.input_tokens);
  const output = count(record.output_tokens);
  const total = count(record.total_tokens);
  const details = asRecord(record.input_tokens_details);
  const cached = count(details?.cached_tokens);
  const usage: ModelUsage = {
    ...(input === undefined ? {} : { inputTokens: input }),
    ...(output === undefined ? {} : { outputTokens: output }),
    ...(total === undefined ? {} : { totalTokens: total }),
    ...(cached === undefined ? {} : { cachedInputTokens: cached }),
  };
  return Object.keys(usage).length === 0 ? undefined : usage;
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function parseJson(data: string): unknown {
  try {
    return JSON.parse(data) as unknown;
  } catch {
    return undefined;
  }
}

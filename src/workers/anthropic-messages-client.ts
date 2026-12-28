/**
 * Claude subscription client: speaks the Anthropic Messages API
 * (`https://api.anthropic.com/v1/messages`) with the OAuth token stored by
 * Claude Code and the `oauth-2025-04-20` beta header.
 *
 * Claude 订阅客户端：使用 Claude Code 保存的 OAuth token 与 `oauth-2025-04-20`
 * beta 头，对 Anthropic Messages API（`https://api.anthropic.com/v1/messages`）说话。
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
import { parseArguments } from "./openai-compatible-client.ts";
import { readSseData } from "./sse-stream.ts";
import { SUBSCRIPTION_BASE_URLS, withSubscriptionCredential } from "./subscription-model.ts";

export interface AnthropicMessagesClientOptions {
  model: string;
  baseUrl?: string;
  effort?: string;
  maxTokens?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  home?: string;
  env?: NodeJS.ProcessEnv;
}

interface AnthropicMessage {
  role: "user" | "assistant";
  content: unknown[];
}

export class AnthropicMessagesClient implements AgentModel {
  readonly #options: AnthropicMessagesClientOptions;
  readonly #fetch: typeof fetch;

  constructor(options: AnthropicMessagesClientOptions) {
    this.#options = options;
    this.#fetch = options.fetchImpl ?? fetch;
  }

  get modelId(): string { return this.#options.model; }

  async complete(input: AgentModelRequest): Promise<AgentModelResponse> {
    if (input.signal.aborted) throw new Error("Native worker was cancelled.");
    const timeout = sleepAwareTimeout(this.#options.timeoutMs ?? 120_000);
    const signal = AbortSignal.any([input.signal, timeout.signal]);
    try {
      return await withSubscriptionCredential("claude", {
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
    const baseUrl = (this.#options.baseUrl ?? SUBSCRIPTION_BASE_URLS.claude).replace(/\/+$/, "");
    const { system, messages } = anthropicMessages(input.messages);
    const tools = input.tools.map((tool) => ({
      name: toProviderToolName(tool.name),
      description: tool.description,
      input_schema: tool.parameters ?? { type: "object", properties: {} },
    }));
    const response = await this.#fetch(`${baseUrl}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "text/event-stream",
        authorization: `Bearer ${credential.accessToken}`,
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "oauth-2025-04-20",
        "user-agent": "claude-cli/2.1.0 (external, cli)",
        "x-app": "cli",
      },
      body: JSON.stringify({
        model: this.#options.model,
        max_tokens: this.#options.maxTokens ?? 16_000,
        ...(system.length === 0 ? {} : { system }),
        messages,
        ...(tools.length === 0 ? {} : { tools }),
        stream: true,
      }),
      signal,
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw Object.assign(
        new Error(`Anthropic answered ${response.status}: ${detail.slice(0, 300)}`),
        { status: response.status },
      );
    }
    const startedAt = Date.now();
    let content = "";
    let reasoning = "";
    let stopReason: string | undefined;
    let inputTokens: number | undefined;
    let outputTokens: number | undefined;
    let cachedTokens: number | undefined;
    let firstTokenMs: number | undefined;
    const toolCalls: AgentToolCall[] = [];
    const openToolBlocks = new Map<number, { id: string; name: string; json: string }>();
    await readSseData(response, (data) => {
      const event = asRecord(parseJson(data));
      if (event === undefined) return;
      const type = asString(event.type);
      if (type === "message_start") {
        const message = asRecord(event.message);
        const usage = asRecord(message?.usage);
        inputTokens = count(usage?.input_tokens) ?? inputTokens;
        cachedTokens = count(usage?.cache_read_input_tokens) ?? cachedTokens;
        return;
      }
      if (type === "content_block_start") {
        const index = count(event.index) ?? 0;
        const block = asRecord(event.content_block);
        if (asString(block?.type) === "tool_use") {
          openToolBlocks.set(index, {
            id: asString(block?.id) || `toolu-${index + 1}`,
            name: asString(block?.name),
            json: "",
          });
        }
        return;
      }
      if (type === "content_block_delta") {
        const index = count(event.index) ?? 0;
        const delta = asRecord(event.delta);
        const deltaType = asString(delta?.type);
        if (deltaType === "text_delta") {
          const text = asString(delta?.text);
          if (text.length > 0) {
            firstTokenMs ??= Date.now() - startedAt;
            content += text;
            try {
              input.onDelta?.(text);
            } catch {
              // A broken sink must not lose the reply. 断开的下游不能丢回复。
            }
          }
          return;
        }
        if (deltaType === "thinking_delta") {
          const thinking = asString(delta?.thinking);
          if (thinking.length > 0) reasoning += thinking;
          return;
        }
        if (deltaType === "input_json_delta") {
          const block = openToolBlocks.get(index);
          if (block !== undefined) block.json += asString(delta?.partial_json);
        }
        return;
      }
      if (type === "content_block_stop") {
        const index = count(event.index) ?? 0;
        const block = openToolBlocks.get(index);
        if (block !== undefined) {
          toolCalls.push({
            id: block.id,
            name: block.name,
            arguments: block.json.length > 0 ? block.json : "{}",
          });
          openToolBlocks.delete(index);
        }
        return;
      }
      if (type === "message_delta") {
        const delta = asRecord(event.delta);
        const reason = asString(delta?.stop_reason);
        if (reason.length > 0) stopReason = reason;
        const usage = asRecord(event.usage);
        outputTokens = count(usage?.output_tokens) ?? outputTokens;
        return;
      }
      if (type === "error") {
        const errorRecord = asRecord(event.error);
        const message = asString(errorRecord?.message) || "Anthropic reported a failed response.";
        throw Object.assign(new Error(message), { status: 502 });
      }
    });
    const byProviderName = new Map(input.tools.map((tool) => [toProviderToolName(tool.name), tool.name]));
    const mappedCalls = toolCalls.map((call) => ({ ...call, name: byProviderName.get(call.name) ?? call.name }));
    const total = inputTokens !== undefined && outputTokens !== undefined ? inputTokens + outputTokens : undefined;
    const usage: ModelUsage | undefined = inputTokens === undefined && outputTokens === undefined && cachedTokens === undefined
      ? undefined
      : {
        ...(inputTokens === undefined ? {} : { inputTokens }),
        ...(outputTokens === undefined ? {} : { outputTokens }),
        ...(total === undefined ? {} : { totalTokens: total }),
        ...(cachedTokens === undefined ? {} : { cachedInputTokens: cachedTokens }),
      };
    return {
      content: content.length > 0 ? content : null,
      toolCalls: mappedCalls,
      ...(reasoning.length > 0 ? { reasoningContent: reasoning } : {}),
      finishReason: stopReason ?? (mappedCalls.length > 0 ? "tool_use" : "end_turn"),
      ...(usage === undefined ? {} : { usage }),
      ...(firstTokenMs === undefined ? {} : { firstTokenMs }),
    };
  }
}

function anthropicMessages(messages: readonly AgentMessage[]): { system: string; messages: AnthropicMessage[] } {
  const systemParts: string[] = [];
  const out: AnthropicMessage[] = [];
  const push = (role: "user" | "assistant", blocks: unknown[]): void => {
    if (blocks.length === 0) return;
    const last = out[out.length - 1];
    if (last !== undefined && last.role === role) last.content.push(...blocks);
    else out.push({ role, content: [...blocks] });
  };
  for (const message of messages) {
    if (message.role === "system") {
      const text = textOf(message.content);
      if (text.length > 0) systemParts.push(text);
      continue;
    }
    if (message.role === "user") {
      push("user", contentBlocks(message.content));
      continue;
    }
    if (message.role === "assistant") {
      const blocks: unknown[] = [];
      const text = textOf(message.content);
      if (text.length > 0) blocks.push({ type: "text", text });
      for (const call of message.toolCalls ?? []) {
        blocks.push({
          type: "tool_use",
          id: call.id,
          name: toProviderToolName(call.name),
          input: parseArguments(call.arguments),
        });
      }
      push("assistant", blocks);
      continue;
    }
    if (message.role === "tool") {
      const content = typeof message.content === "string" ? message.content : contentBlocks(message.content);
      push("user", [{ type: "tool_result", tool_use_id: message.toolCallId ?? "", content }]);
    }
  }
  return { system: systemParts.join("\n\n"), messages: out };
}

function contentBlocks(content: string | AgentContentPart[] | null): unknown[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  return (content ?? []).flatMap((part) => part.type === "text"
    ? [{ type: "text", text: part.text }]
    : imageBlock(part.image_url.url));
}

function imageBlock(url: string): unknown[] {
  const match = /^data:([^;,]+);base64,(.*)$/s.exec(url);
  if (match === null) return [];
  return [{ type: "image", source: { type: "base64", media_type: match[1], data: match[2] } }];
}

function textOf(content: string | AgentContentPart[] | null): string {
  if (typeof content === "string") return content;
  return (content ?? []).map((part) => part.type === "text" ? part.text : "").join("");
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

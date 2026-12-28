/**
 * Gemini subscription client: speaks the Cloud Code Assist protocol
 * (`https://cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse`)
 * with the Google OAuth token stored by the Gemini CLI, resolving the account's
 * Code Assist project through `loadCodeAssist` first.
 *
 * Gemini 订阅客户端：使用 Gemini CLI 保存的 Google OAuth token，对 Cloud Code Assist
 * 协议（`https://cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse`）
 * 说话，并先通过 `loadCodeAssist` 解析账号的 Code Assist project。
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

export interface GoogleGenAiClientOptions {
  model: string;
  baseUrl?: string;
  effort?: string;
  maxTokens?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  home?: string;
  env?: NodeJS.ProcessEnv;
}

export class GoogleGenAiClient implements AgentModel {
  readonly #options: GoogleGenAiClientOptions;
  readonly #fetch: typeof fetch;
  #project: string | undefined;

  constructor(options: GoogleGenAiClientOptions) {
    this.#options = options;
    this.#fetch = options.fetchImpl ?? fetch;
  }

  get modelId(): string { return this.#options.model; }

  async complete(input: AgentModelRequest): Promise<AgentModelResponse> {
    if (input.signal.aborted) throw new Error("Native worker was cancelled.");
    const timeout = sleepAwareTimeout(this.#options.timeoutMs ?? 120_000);
    const signal = AbortSignal.any([input.signal, timeout.signal]);
    try {
      return await withSubscriptionCredential("gemini", {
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
    const baseUrl = (this.#options.baseUrl ?? SUBSCRIPTION_BASE_URLS.gemini).replace(/\/+$/, "");
    if (this.#project === undefined) {
      this.#project = await this.#loadProject(baseUrl, credential, signal);
    }
    const { system, contents } = geminiContents(input.messages);
    const declarations = input.tools.map((tool) => ({
      name: toProviderToolName(tool.name),
      description: tool.description,
      parameters: tool.parameters ?? { type: "object", properties: {} },
    }));
    const response = await this.#fetch(`${baseUrl}/v1internal:streamGenerateContent?alt=sse`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "text/event-stream",
        authorization: `Bearer ${credential.accessToken}`,
      },
      body: JSON.stringify({
        model: this.#options.model,
        ...(this.#project === undefined ? {} : { project: this.#project }),
        request: {
          contents,
          ...(system.length === 0 ? {} : { systemInstruction: { parts: [{ text: system }] } }),
          ...(declarations.length === 0 ? {} : { tools: [{ functionDeclarations: declarations }] }),
          ...(this.#options.maxTokens === undefined ? {} : { generationConfig: { maxOutputTokens: this.#options.maxTokens } }),
        },
      }),
      signal,
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw Object.assign(
        new Error(`Gemini answered ${response.status}: ${detail.slice(0, 300)}`),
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
      const chunk = asRecord(parseJson(data));
      const body = asRecord(chunk?.response) ?? chunk;
      if (body === undefined) return;
      const candidates = Array.isArray(body.candidates) ? body.candidates : [];
      const candidate = asRecord(candidates[0]);
      const parts = Array.isArray(asRecord(candidate?.content)?.parts)
        ? asRecord(candidate?.content)?.parts as unknown[]
        : [];
      for (const rawPart of parts) {
        const part = asRecord(rawPart);
        if (part === undefined) continue;
        const text = asString(part.text);
        if (text.length > 0) {
          firstTokenMs ??= Date.now() - startedAt;
          if (part.thought === true) {
            reasoning += text;
          } else {
            content += text;
            try {
              input.onDelta?.(text);
            } catch {
              // A broken sink must not lose the reply. 断开的下游不能丢回复。
            }
          }
        }
        const call = asRecord(part.functionCall);
        if (call !== undefined) {
          const name = asString(call.name);
          if (name.length > 0) {
            toolCalls.push({
              id: `call-${toolCalls.length + 1}`,
              name,
              arguments: JSON.stringify(call.args ?? {}),
            });
          }
        }
      }
      const reason = asString(candidate?.finishReason);
      if (reason === "MAX_TOKENS") finishReason = "length";
      else if (reason === "STOP" || reason.length > 0) finishReason = "stop";
      usage = geminiUsage(body.usageMetadata) ?? usage;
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

  async #loadProject(baseUrl: string, credential: OAuthCredential, signal: AbortSignal): Promise<string | undefined> {
    const response = await this.#fetch(`${baseUrl}/v1internal:loadCodeAssist`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        authorization: `Bearer ${credential.accessToken}`,
      },
      body: JSON.stringify({
        cloudaicompanionProject: "",
        metadata: { ideType: "GEMINI_CLI", platform: "PLATFORM_UNSPECIFIED", pluginType: "GEMINI" },
      }),
      signal,
    });
    if (!response.ok) return undefined;
    const body = asRecord(await response.json().catch(() => undefined));
    return projectIdOf(body?.cloudaicompanionProject) ?? projectIdOf(body?.currentCloudaicompanionProject);
  }
}

function projectIdOf(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim().length > 0) return value.trim();
  const record = asRecord(value);
  const id = asString(record?.id).trim() || asString(record?.projectId).trim();
  return id.length > 0 ? id : undefined;
}

function geminiContents(messages: readonly AgentMessage[]): { system: string; contents: unknown[] } {
  const systemParts: string[] = [];
  const contents: unknown[] = [];
  const toolNamesById = new Map<string, string>();
  for (const message of messages) {
    if (message.role === "system") {
      const text = textOf(message.content);
      if (text.length > 0) systemParts.push(text);
      continue;
    }
    if (message.role === "user") {
      contents.push({ role: "user", parts: geminiParts(message.content) });
      continue;
    }
    if (message.role === "assistant") {
      const parts: unknown[] = [];
      const text = textOf(message.content);
      if (text.length > 0) parts.push({ text });
      for (const call of message.toolCalls ?? []) {
        const name = toProviderToolName(call.name);
        toolNamesById.set(call.id, name);
        parts.push({ functionCall: { name, args: parseArguments(call.arguments) } });
      }
      if (parts.length > 0) contents.push({ role: "model", parts });
      continue;
    }
    if (message.role === "tool") {
      const name = toolNamesById.get(message.toolCallId ?? "") ?? "tool";
      const text = textOf(message.content);
      contents.push({
        role: "user",
        parts: [{ functionResponse: { name, response: { content: text } } }],
      });
    }
  }
  return { system: systemParts.join("\n\n"), contents };
}

function geminiParts(content: string | AgentContentPart[] | null): unknown[] {
  if (typeof content === "string") return [{ text: content }];
  return (content ?? []).flatMap((part): unknown[] => {
    if (part.type === "text") return [{ text: part.text }];
    const match = /^data:([^;,]+);base64,(.*)$/s.exec(part.image_url.url);
    return match === null ? [] : [{ inlineData: { mimeType: match[1], data: match[2] } }];
  });
}

function textOf(content: string | AgentContentPart[] | null): string {
  if (typeof content === "string") return content;
  return (content ?? []).map((part) => part.type === "text" ? part.text : "").join("");
}

function geminiUsage(value: unknown): ModelUsage | undefined {
  const record = asRecord(value);
  if (record === undefined) return undefined;
  const input = count(record.promptTokenCount);
  const output = count(record.candidatesTokenCount);
  const total = count(record.totalTokenCount);
  const cached = count(record.cachedContentTokenCount);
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

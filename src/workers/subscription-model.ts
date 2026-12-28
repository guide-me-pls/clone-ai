/**
 * Factory and model discovery for official subscription accounts: one
 * `AgentModel` per provider protocol, backed by the official CLI OAuth store.
 *
 * 官方订阅账号的工厂与模型发现：每个提供方协议一个 `AgentModel`，由官方 CLI OAuth
 * 凭据库支撑。
 */
import type { AgentModel } from "../agent/loop.ts";
import {
  forceRefreshOAuthCredential,
  freshOAuthCredential,
  type ModelOAuthProvider,
  type OAuthCredential,
} from "../integrations/oauth-credentials.ts";
import { errorStatus } from "./model-routing.ts";
import { OpenAiCompatibleClient } from "./openai-compatible-client.ts";
import { AnthropicMessagesClient } from "./anthropic-messages-client.ts";
import { GoogleGenAiClient } from "./google-genai-client.ts";
import { ResponsesApiClient } from "./responses-api-client.ts";

export const SUBSCRIPTION_BASE_URLS: Record<ModelOAuthProvider, string> = {
  codex: "https://chatgpt.com/backend-api/codex",
  claude: "https://api.anthropic.com",
  gemini: "https://cloudcode-pa.googleapis.com",
  kimi: "https://api.kimi.com/coding/v1",
};

export const SUBSCRIPTION_DEFAULT_MODELS: Record<ModelOAuthProvider, string[]> = {
  codex: ["gpt-5.6-terra", "gpt-5.6-sol", "gpt-5.5"],
  claude: ["claude-sonnet-4-5", "claude-opus-4-5"],
  gemini: ["gemini-2.5-pro", "gemini-2.5-flash"],
  kimi: ["kimi-for-coding"],
};

export interface SubscriptionModelOptions {
  model: string;
  baseUrl?: string;
  effort?: string;
  maxTokens?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  home?: string;
  env?: NodeJS.ProcessEnv;
}

export interface SubscriptionCredentialOptions {
  home?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}

/** Read the credential for a subscription call, or fail with a clear 401. 读取订阅调用凭据，缺失时以明确的 401 失败。 */
export async function resolveSubscriptionCredential(
  provider: ModelOAuthProvider,
  options: SubscriptionCredentialOptions = {},
): Promise<OAuthCredential> {
  const credential = await freshOAuthCredential(provider, options);
  if (credential === undefined) {
    throw Object.assign(
      new Error(`未找到 ${provider} 的官方登录凭据，请先完成官方登录（打开官方登录页或运行 CLI 登录命令）。`),
      { status: 401 },
    );
  }
  return credential;
}

/**
 * Run one provider call with the stored credential; when the provider answers
 * 401, refresh the token once and retry before surfacing the failure.
 *
 * 用已存凭据执行一次提供方调用；提供方返回 401 时先刷新一次 token 再重试，仍失败才抛出。
 */
export async function withSubscriptionCredential<T>(
  provider: ModelOAuthProvider,
  options: SubscriptionCredentialOptions,
  call: (credential: OAuthCredential) => Promise<T>,
): Promise<T> {
  const credential = await resolveSubscriptionCredential(provider, options);
  try {
    return await call(credential);
  } catch (error) {
    if (errorStatus(error) === 401) {
      const refreshed = await forceRefreshOAuthCredential(provider, options);
      if (refreshed !== undefined && refreshed.accessToken !== credential.accessToken) {
        return await call(refreshed);
      }
    }
    throw error;
  }
}

/** Build the protocol client for one official subscription provider. 为一个官方订阅提供方构建协议客户端。 */
export function createSubscriptionModel(
  oauth: ModelOAuthProvider,
  options: SubscriptionModelOptions,
): AgentModel {
  const baseUrl = options.baseUrl ?? SUBSCRIPTION_BASE_URLS[oauth];
  const shared = {
    model: options.model,
    baseUrl,
    ...(options.effort === undefined ? {} : { effort: options.effort }),
    ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
    ...(options.home === undefined ? {} : { home: options.home }),
    ...(options.env === undefined ? {} : { env: options.env }),
  };
  switch (oauth) {
    case "codex":
      return new ResponsesApiClient(shared);
    case "claude":
      return new AnthropicMessagesClient(shared);
    case "gemini":
      return new GoogleGenAiClient(shared);
    case "kimi":
      return new OpenAiCompatibleClient({
        ...shared,
        resolveApiKey: async () => (await freshOAuthCredential("kimi", {
          ...(options.home === undefined ? {} : { home: options.home }),
          ...(options.env === undefined ? {} : { env: options.env }),
          ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
        }))?.accessToken,
      });
  }
}

export interface SubscriptionModelList {
  ok: boolean;
  models: Array<{ id: string; label?: string }>;
  error?: string;
}

/**
 * Ask the provider's own model listing for the models this subscription can
 * use. Each provider exposes a different shape; failures return `ok: false`
 * so the caller can fall back to the default list.
 *
 * 向提供方自己的模型列表接口询问该订阅可用的模型。每个提供方形状不同；失败返回
 * `ok: false`，让调用方退回默认列表。
 */
export async function discoverSubscriptionModels(
  provider: ModelOAuthProvider,
  options: SubscriptionCredentialOptions & { timeoutMs?: number } = {},
): Promise<SubscriptionModelList> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 5_000);
  try {
    return await withSubscriptionCredential(provider, options, async (credential) => {
      switch (provider) {
        case "codex":
          return discoverCodexModels(credential, fetchImpl, timeout);
        case "claude":
          return discoverClaudeModels(credential, fetchImpl, timeout);
        case "gemini":
          return discoverGeminiModels(credential, fetchImpl, timeout);
        case "kimi":
          return discoverKimiModels(credential, fetchImpl, timeout);
      }
    });
  } catch (error) {
    return { ok: false, models: [], error: error instanceof Error ? error.message : String(error) };
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

async function discoverCodexModels(
  credential: OAuthCredential,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
): Promise<SubscriptionModelList> {
  const response = await fetchImpl(`${SUBSCRIPTION_BASE_URLS.codex}/models?client_version=0.1.0`, {
    method: "GET",
    headers: {
      accept: "application/json",
      authorization: `Bearer ${credential.accessToken}`,
      originator: "codex_cli_rs",
      ...(credential.accountId === undefined ? {} : { "chatgpt-account-id": credential.accountId }),
    },
    signal,
  });
  if (!response.ok) {
    return { ok: false, models: [], error: `Codex models answered ${response.status}.` };
  }
  const body = asRecord(await response.json().catch(() => undefined));
  const rows = Array.isArray(body?.models) ? body.models : [];
  const models = rows
    .map((row) => asRecord(row))
    .filter((row): row is Record<string, unknown> => row !== undefined)
    .filter((row) => {
      const visibility = asString(row.visibility);
      return visibility.length === 0 || visibility === "list";
    })
    .map((row, index) => ({
      id: asString(row.slug),
      label: asString(row.display_name),
      priority: typeof row.priority === "number" && Number.isFinite(row.priority) ? row.priority : Number.POSITIVE_INFINITY,
      index,
    }))
    .filter((entry) => entry.id.length > 0)
    .sort((left, right) => left.priority - right.priority || left.index - right.index)
    .map((entry) => ({ id: entry.id, ...(entry.label.length === 0 ? {} : { label: entry.label }) }));
  return models.length === 0
    ? { ok: false, models: [], error: "Codex models returned no listed model." }
    : { ok: true, models };
}

async function discoverClaudeModels(
  credential: OAuthCredential,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
): Promise<SubscriptionModelList> {
  const response = await fetchImpl(`${SUBSCRIPTION_BASE_URLS.claude}/v1/models?limit=100`, {
    method: "GET",
    headers: {
      accept: "application/json",
      authorization: `Bearer ${credential.accessToken}`,
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "oauth-2025-04-20",
    },
    signal,
  });
  if (!response.ok) {
    return { ok: false, models: [], error: `Claude models answered ${response.status}.` };
  }
  const body = asRecord(await response.json().catch(() => undefined));
  const rows = Array.isArray(body?.data) ? body.data : [];
  const models = rows
    .map((row) => asRecord(row))
    .filter((row): row is Record<string, unknown> => row !== undefined)
    .map((row) => ({ id: asString(row.id), label: asString(row.display_name) }))
    .filter((entry) => entry.id.length > 0)
    .map((entry) => ({ id: entry.id, ...(entry.label.length === 0 ? {} : { label: entry.label }) }));
  return models.length === 0
    ? { ok: false, models: [], error: "Claude models returned no model." }
    : { ok: true, models };
}

async function geminiProject(
  credential: OAuthCredential,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
): Promise<string | undefined> {
  const response = await fetchImpl(`${SUBSCRIPTION_BASE_URLS.gemini}/v1internal:loadCodeAssist`, {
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

function projectIdOf(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim().length > 0) return value.trim();
  const record = asRecord(value);
  const id = asString(record?.id) || asString(record?.projectId);
  return id.length > 0 ? id : undefined;
}

async function discoverGeminiModels(
  credential: OAuthCredential,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
): Promise<SubscriptionModelList> {
  const project = await geminiProject(credential, fetchImpl, signal);
  const response = await fetchImpl(`${SUBSCRIPTION_BASE_URLS.gemini}/v1internal:fetchAvailableModels`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      authorization: `Bearer ${credential.accessToken}`,
    },
    body: JSON.stringify(project === undefined ? {} : { project }),
    signal,
  });
  if (!response.ok) {
    return { ok: false, models: [], error: `Gemini models answered ${response.status}.` };
  }
  const body = asRecord(await response.json().catch(() => undefined));
  const table = asRecord(body?.models) ?? {};
  const models = Object.entries(table)
    .map(([id, value]) => {
      const record = asRecord(value);
      const label = asString(record?.displayName);
      return { id: id.trim(), ...(label.length === 0 ? {} : { label }) };
    })
    .filter((entry) => entry.id.length > 0);
  return models.length === 0
    ? { ok: false, models: [], error: "Gemini models returned no model." }
    : { ok: true, models };
}

async function discoverKimiModels(
  credential: OAuthCredential,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
): Promise<SubscriptionModelList> {
  const response = await fetchImpl(`${SUBSCRIPTION_BASE_URLS.kimi}/models`, {
    method: "GET",
    headers: { accept: "application/json", authorization: `Bearer ${credential.accessToken}` },
    signal,
  });
  if (!response.ok) {
    return { ok: false, models: [], error: `Kimi models answered ${response.status}.` };
  }
  const body = asRecord(await response.json().catch(() => undefined));
  const rows = Array.isArray(body?.data) ? body.data : [];
  const models = rows
    .map((row) => asRecord(row))
    .filter((row): row is Record<string, unknown> => row !== undefined)
    .map((row) => ({ id: asString(row.id), label: asString(row.name) }))
    .filter((entry) => entry.id.length > 0)
    .map((entry) => ({ id: entry.id, ...(entry.label.length === 0 ? {} : { label: entry.label }) }));
  return models.length === 0
    ? { ok: false, models: [], error: "Kimi models returned no model." }
    : { ok: true, models };
}

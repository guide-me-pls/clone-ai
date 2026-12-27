/**
 * Provider presets, API tutorials and model discovery for the Models &
 * accounts page. Each preset is an OpenAI-compatible root (or a versioned root
 * such as GLM's `/api/coding/paas/v4` or Gemini's `/v1beta/openai`).
 *
 * 模型与账号页面的服务商预设、API 教程与模型发现。每个预设都是 OpenAI 兼容根地址
 * （或带版本段的根地址，例如 GLM 的 `/api/coding/paas/v4` 与 Gemini 的 `/v1beta/openai`）。
 */
import { modelsUrl } from "../workers/api-endpoint.ts";

export interface ModelProviderPreset {
  id: string;
  name: string;
  baseUrl: string;
  description: string;
  keyLabel: string;
  needsBaseUrl: boolean;
  /** Platform row this preset belongs to, when it is one of the five account platforms. 所属账号平台行。 */
  platform?: "codex" | "claude" | "gemini" | "kimi" | "glm";
  /** Console page where the owner creates an API key. 创建 API Key 的控制台页面。 */
  keyUrl?: string;
  /** Step-by-step API import tutorial. API 导入分步教程。 */
  steps?: string[];
}

export interface ProviderModel {
  id: string;
  label?: string;
}

export interface ResolvedProvider {
  id: string;
  name: string;
  baseUrl: string;
  preset?: ModelProviderPreset;
}

export type ProviderResolution =
  | { ok: true; provider: ResolvedProvider }
  | { ok: false; error: string };

export type ProviderModelFetchResult =
  | { ok: true; models: ProviderModel[] }
  | { ok: false; status: 400 | 502; error: string };

export const MODEL_PROVIDER_PRESETS: readonly ModelProviderPreset[] = Object.freeze([
  Object.freeze({
    id: "openai",
    name: "OpenAI",
    baseUrl: "https://api.openai.com",
    description: "OpenAI 官方 API（按量计费）",
    keyLabel: "OpenAI API Key",
    needsBaseUrl: false,
    platform: "codex",
    keyUrl: "https://platform.openai.com/api-keys",
    steps: [
      "打开 platform.openai.com → API Keys，创建一个新的 Secret Key。",
      "复制以 sk- 开头的 Key，粘贴到 API Key 输入框。",
      "接口地址保持 https://api.openai.com，连接后自动读取可用模型。",
    ],
  }),
  Object.freeze({
    id: "anthropic",
    name: "Anthropic",
    baseUrl: "https://api.anthropic.com",
    description: "Anthropic 官方 API（按量计费）",
    keyLabel: "Anthropic API Key",
    needsBaseUrl: false,
    platform: "claude",
    keyUrl: "https://console.anthropic.com/settings/keys",
    steps: [
      "打开 console.anthropic.com → API Keys，创建一个新的 Key。",
      "复制以 sk-ant- 开头的 Key，粘贴到 API Key 输入框。",
      "接口地址保持 https://api.anthropic.com，连接后自动读取可用模型。",
    ],
  }),
  Object.freeze({
    id: "gemini",
    name: "Google Gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    description: "Google AI Studio API（OpenAI 兼容端点）",
    keyLabel: "Gemini API Key",
    needsBaseUrl: false,
    platform: "gemini",
    keyUrl: "https://aistudio.google.com/apikey",
    steps: [
      "打开 aistudio.google.com/apikey，创建一个 Gemini API Key。",
      "复制 Key，粘贴到 API Key 输入框。",
      "接口地址保持 https://generativelanguage.googleapis.com/v1beta/openai。",
    ],
  }),
  Object.freeze({
    id: "deepseek",
    name: "DeepSeek",
    baseUrl: "https://api.deepseek.com",
    description: "DeepSeek 官方 API（按量计费）",
    keyLabel: "DeepSeek API Key",
    needsBaseUrl: false,
    keyUrl: "https://platform.deepseek.com/api_keys",
  }),
  Object.freeze({
    id: "kimi",
    name: "Kimi / Moonshot",
    baseUrl: "https://api.moonshot.cn",
    description: "月之暗面 Kimi 官方 API（按量计费）",
    keyLabel: "Moonshot API Key",
    needsBaseUrl: false,
    platform: "kimi",
    keyUrl: "https://platform.moonshot.cn/console/api-keys",
    steps: [
      "打开 platform.moonshot.cn → API Keys，创建一个新的 API Key。",
      "复制 Key，粘贴到 API Key 输入框。",
      "接口地址保持 https://api.moonshot.cn，连接后自动读取可用模型。",
    ],
  }),
  Object.freeze({
    id: "glm",
    name: "GLM / 智谱",
    baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
    description: "智谱 GLM Coding Plan（OpenAI 兼容端点）",
    keyLabel: "GLM Coding Plan API Key",
    needsBaseUrl: false,
    platform: "glm",
    keyUrl: "https://bigmodel.cn/apikey/coding-plan-per",
    steps: [
      "打开 bigmodel.cn → 编程套餐 → 套餐概览，新建 Coding Plan 专用 API Key（不要用普通按量 Key）。",
      "复制 Key，粘贴到 API Key 输入框。",
      "接口地址保持 https://open.bigmodel.cn/api/coding/paas/v4。",
    ],
  }),
  Object.freeze({
    id: "qwen",
    name: "通义千问",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode",
    description: "阿里云百炼 DashScope 兼容模式 API",
    keyLabel: "DashScope API Key",
    needsBaseUrl: false,
    keyUrl: "https://bailian.console.aliyun.com/",
  }),
  Object.freeze({
    id: "siliconflow",
    name: "硅基流动",
    baseUrl: "https://api.siliconflow.cn",
    description: "SiliconFlow 聚合 API（按量计费）",
    keyLabel: "SiliconFlow API Key",
    needsBaseUrl: false,
    keyUrl: "https://cloud.siliconflow.cn/account/ak",
  }),
  Object.freeze({
    id: "openrouter",
    name: "OpenRouter",
    baseUrl: "https://openrouter.ai/api",
    description: "OpenRouter 聚合 API（按量计费）",
    keyLabel: "OpenRouter API Key",
    needsBaseUrl: false,
    keyUrl: "https://openrouter.ai/settings/keys",
  }),
  Object.freeze({
    id: "minimax",
    name: "MiniMax",
    baseUrl: "https://api.minimax.chat",
    description: "MiniMax 官方 API（按量计费）",
    keyLabel: "MiniMax API Key",
    needsBaseUrl: false,
    keyUrl: "https://platform.minimaxi.com/user-center/basic-information/interface-key",
  }),
  Object.freeze({
    id: "custom",
    name: "自定义接口",
    baseUrl: "",
    description: "任意 OpenAI 兼容接口，例如自建代理或公司网关",
    keyLabel: "API Key（可选）",
    needsBaseUrl: true,
  }),
]);

const PROVIDER_PROFILE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const MAX_MODELS = 200;

export function providerPreset(providerId: string | undefined): ModelProviderPreset | undefined {
  if (providerId === undefined) return undefined;
  return MODEL_PROVIDER_PRESETS.find((preset) => preset.id === providerId);
}

/** Keep only a safe profile id; anything else becomes the custom connection. 只保留安全的资料 id，其余归为自定义连接。 */
export function safeProviderProfileId(value: unknown): string {
  if (typeof value !== "string") return "custom";
  const trimmed = value.trim();
  return PROVIDER_PROFILE_ID.test(trimmed) ? trimmed : "custom";
}

export function isHttpBaseUrl(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0 || /\s/.test(trimmed)) return false;
  try {
    const url = new URL(trimmed);
    return (url.protocol === "http:" || url.protocol === "https:") && url.hostname.length > 0;
  } catch {
    return false;
  }
}

export function normalizeBaseUrl(value: string): string {
  return value.trim().replace(/\/+$/, "");
}

/**
 * Resolve a discovery request to a concrete root. Known presets use their
 * fixed root; custom providers must supply an http(s) address.
 *
 * 把发现请求解析成具体根地址。已知预设使用固定根地址；自定义供应商必须提供 http(s) 地址。
 */
export function resolveDiscoveryProvider(providerId: unknown, baseUrl: unknown): ProviderResolution {
  if (providerId !== undefined && typeof providerId !== "string") {
    return { ok: false, error: "providerId must be a string." };
  }
  const trimmedId = typeof providerId === "string" ? providerId.trim() : "";
  const preset = providerPreset(trimmedId.length === 0 ? undefined : trimmedId);
  if (preset !== undefined && preset.baseUrl.length > 0) {
    return { ok: true, provider: { id: preset.id, name: preset.name, baseUrl: preset.baseUrl, preset } };
  }
  if (baseUrl !== undefined && typeof baseUrl !== "string") {
    return { ok: false, error: "baseUrl must be a string." };
  }
  const raw = typeof baseUrl === "string" ? normalizeBaseUrl(baseUrl) : "";
  if (raw.length === 0) {
    return { ok: false, error: "请填写接口地址（Base URL），例如 https://api.example.com。" };
  }
  if (!isHttpBaseUrl(raw)) {
    return { ok: false, error: "接口地址必须以 http:// 或 https:// 开头，且不能包含空格。" };
  }
  const custom = providerPreset("custom")!;
  return {
    ok: true,
    provider: {
      id: preset?.id ?? custom.id,
      name: preset?.name ?? custom.name,
      baseUrl: raw,
      preset: preset ?? custom,
    },
  };
}

/**
 * Fetch the model catalog from `${baseUrl}/v1/models`. The key is optional,
 * sent only as a bearer header, and scrubbed from every error message.
 *
 * 从 `${baseUrl}/v1/models` 获取模型目录。密钥可选，只放在 Bearer 请求头里，并在所有错误
 * 信息中抹掉。
 */
export async function fetchProviderModels(
  baseUrl: string,
  apiKey?: string,
  options: { timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<ProviderModelFetchResult> {
  const root = normalizeBaseUrl(baseUrl);
  if (!isHttpBaseUrl(root)) {
    return { ok: false, status: 400, error: "接口地址必须以 http:// 或 https:// 开头。" };
  }
  const key = typeof apiKey === "string" ? apiKey.trim() : "";
  if (/[\r\n]/.test(key)) {
    return { ok: false, status: 400, error: "API Key 格式无效。" };
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 8_000);
  timeout.unref();
  const headers: Record<string, string> = { accept: "application/json" };
  if (key.length > 0) headers.authorization = `Bearer ${key}`;
  try {
    const response = await (options.fetchImpl ?? fetch)(modelsUrl(root), {
      method: "GET",
      headers,
      signal: controller.signal,
    });
    if (!response.ok) {
      return {
        ok: false,
        status: 502,
        error: response.status === 401 || response.status === 403
          ? `模型服务返回 HTTP ${response.status}，请检查 API Key 或账户权限。`
          : `模型服务返回 HTTP ${response.status}，无法读取模型列表。`,
      };
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      return { ok: false, status: 502, error: "模型服务返回的不是有效的 JSON。" };
    }
    const models = parseProviderModelList(payload);
    if (models.length === 0) {
      return { ok: false, status: 502, error: "模型服务没有返回任何可用模型。" };
    }
    return { ok: true, models };
  } catch (error: unknown) {
    const timeoutHit = controller.signal.aborted || (error instanceof Error && error.name === "AbortError");
    const rawMessage = timeoutHit
      ? "连接模型服务超时，请检查接口地址或网络。"
      : `无法连接模型服务：${error instanceof Error ? error.message : String(error)}`;
    return { ok: false, status: 502, error: scrubSecret(rawMessage, key) };
  } finally {
    clearTimeout(timeout);
  }
}

export function parseProviderModelList(payload: unknown): ProviderModel[] {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return [];
  const record = payload as Record<string, unknown>;
  const entries = Array.isArray(record.data) ? record.data : Array.isArray(record.models) ? record.models : [];
  const seen = new Set<string>();
  const models: ProviderModel[] = [];
  for (const entry of entries) {
    let id = "";
    let label = "";
    if (typeof entry === "string") {
      id = entry.trim();
    } else if (typeof entry === "object" && entry !== null && !Array.isArray(entry)) {
      const value = entry as Record<string, unknown>;
      id = typeof value.id === "string" ? value.id.trim() : typeof value.model === "string" ? value.model.trim() : "";
      for (const candidate of [value.display_name, value.label, value.name]) {
        if (typeof candidate === "string" && candidate.trim().length > 0) {
          label = candidate.trim();
          break;
        }
      }
    }
    if (id.length === 0 || seen.has(id)) continue;
    seen.add(id);
    models.push(label.length > 0 && label !== id ? { id, label } : { id });
    if (models.length >= MAX_MODELS) break;
  }
  return models;
}

/** Build the profile's stored model ids, always including its selected model. 生成资料保存的模型 id，始终包含已选模型。 */
export function normalizeProfileModels(value: unknown, requiredModel: string): string[] {
  const models: string[] = [];
  const seen = new Set<string>();
  const add = (raw: unknown): void => {
    if (typeof raw !== "string") return;
    const id = raw.trim();
    if (id.length === 0 || seen.has(id) || models.length >= MAX_MODELS) return;
    seen.add(id);
    models.push(id);
  };
  if (Array.isArray(value)) {
    const limit = value.some((entry) => typeof entry === "string" && entry.trim() === requiredModel) ? MAX_MODELS : MAX_MODELS - 1;
    for (const entry of value) {
      if (models.length >= limit) break;
      add(entry);
    }
  }
  add(requiredModel);
  return models;
}

function scrubSecret(message: string, secret: string): string {
  return secret.length > 0 ? message.split(secret).join("***") : message;
}

/**
 * Local account detection and import for the Models & accounts page.
 *
 * Two different things live on this page and must not be mixed: an official
 * subscription login (OAuth credentials written by the official CLI, reached
 * through the platform's official login page) and a local API-key or
 * custom-endpoint configuration (for example Codex or Claude Code pointed at
 * Magpie). The module reads both read-only, never echoing secrets, and imports
 * the local API configuration as an OpenAI-compatible model profile when its
 * endpoint can be reached that way.
 *
 * 模型与账号页面的本机账号检测与导入。
 *
 * 这个页面上的两件事不能混为一谈：官方订阅登录（官方 CLI 写入的 OAuth 凭据，经平台官方登录页
 * 完成）与本机 API Key / 自定义端点配置（例如指向 Magpie 的 Codex 或 Claude Code）。本模块
 * 只读两者且绝不回显密钥，并在本机 API 配置的端点兼容 OpenAI 协议时把它导入为模型 Profile。
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import type { ModelProfile } from "../config/clone-config.ts";
import { normalizeProfileModels } from "./model-providers.ts";
import { fetchProviderModels } from "./model-providers.ts";
import type { ModelOAuthProvider } from "./oauth-credentials.ts";
import {
  SUBSCRIPTION_BASE_URLS,
  SUBSCRIPTION_DEFAULT_MODELS,
  discoverSubscriptionModels,
} from "../workers/subscription-model.ts";

export type ModelAccountPlatformId = "codex" | "claude" | "gemini" | "kimi" | "glm";

export interface ModelAccountApiGuide {
  /** Provider preset id used by the API Key form. API Key 表单使用的服务商预设 id。 */
  providerId: string;
  name: string;
  baseUrl: string;
  keyLabel: string;
  keyUrl: string;
  steps: string[];
}

export interface ModelAccountPlatform {
  id: ModelAccountPlatformId;
  name: string;
  vendor: string;
  accountName: string;
  /** Official login page opened in the browser. 在浏览器中打开的官方登录页。 */
  loginUrl: string;
  loginCommand: string;
  loginHint: string;
  api: ModelAccountApiGuide;
}

/** Official subscription login (OAuth credential from the official CLI). 官方订阅登录（官方 CLI 的 OAuth 凭据）。 */
export interface SubscriptionDetection {
  detected: boolean;
  /** Whether the official login can be imported as a subscription profile. 官方登录能否导入为订阅 Profile。 */
  importable?: boolean;
  account?: string;
  source?: string;
  detail?: string;
  /** Why the detected official login cannot be imported, when it cannot. 检测到的官方登录不能导入时的原因。 */
  reason?: string;
}

export interface DetectedModelAccount {
  platform: ModelAccountPlatformId;
  /** Local API-key or custom-endpoint config found on this machine. 本机找到的 API Key 或自定义端点配置。 */
  detected: boolean;
  importable: boolean;
  account?: string;
  source?: string;
  detail?: string;
  baseUrl?: string;
  model?: string;
  models?: string[];
  reason?: string;
  /** Official subscription login status, read only from official OAuth credential stores. 官方订阅登录状态，只读官方 OAuth 凭据库。 */
  subscription: SubscriptionDetection;
  /** Internal only; stripped before any HTTP response. 仅内部使用；任何 HTTP 响应前移除。 */
  apiKey?: string;
}

export type ModelAccountDetection = Omit<DetectedModelAccount, "apiKey">;

export interface ModelAccountPlatformStatus extends Omit<ModelAccountPlatform, "api"> {
  api: ModelAccountApiGuide;
  detection: ModelAccountDetection;
}

export interface ModelAccountDetectionOptions {
  home: string;
  env?: NodeJS.ProcessEnv;
}

const OPENAI_API_BASE = "https://api.openai.com";
const ANTHROPIC_API_BASE = "https://api.anthropic.com";
const GEMINI_OPENAI_BASE = "https://generativelanguage.googleapis.com/v1beta/openai";
const KIMI_API_BASE = "https://api.moonshot.cn";
const GLM_CODING_BASE = "https://open.bigmodel.cn/api/coding/paas/v4";
const GLM_INTL_CODING_BASE = "https://api.z.ai/api/coding/paas/v4";

export const MODEL_ACCOUNT_PLATFORMS: readonly ModelAccountPlatform[] = Object.freeze([
  Object.freeze({
    id: "codex",
    name: "Codex",
    vendor: "OpenAI",
    accountName: "ChatGPT 账号",
    loginUrl: "https://chatgpt.com/auth/login",
    loginCommand: "codex login",
    loginHint: "打开 ChatGPT 官方登录页登录；本机 CLI 授权运行 codex login（会打开同一官方登录页）。",
    api: Object.freeze({
      providerId: "openai",
      name: "OpenAI API",
      baseUrl: OPENAI_API_BASE,
      keyLabel: "OpenAI API Key",
      keyUrl: "https://platform.openai.com/api-keys",
      steps: Object.freeze([
        "打开 platform.openai.com → API Keys，创建一个新的 Secret Key。",
        "复制以 sk- 开头的 Key，粘贴到上方的 API Key 输入框。",
        "接口地址保持 https://api.openai.com，模型会自动从 /v1/models 读取。",
      ]) as string[],
    }),
  }),
  Object.freeze({
    id: "claude",
    name: "Claude",
    vendor: "Anthropic",
    accountName: "Claude 账号",
    loginUrl: "https://claude.ai/login",
    loginCommand: "claude",
    loginHint: "打开 Claude 官方登录页登录；本机 CLI 授权运行 claude 后输入 /login。",
    api: Object.freeze({
      providerId: "anthropic",
      name: "Anthropic API",
      baseUrl: ANTHROPIC_API_BASE,
      keyLabel: "Anthropic API Key",
      keyUrl: "https://console.anthropic.com/settings/keys",
      steps: Object.freeze([
        "打开 console.anthropic.com → API Keys，创建一个新的 Key。",
        "复制以 sk-ant- 开头的 Key，粘贴到上方的 API Key 输入框。",
        "接口地址保持 https://api.anthropic.com，连接后会自动读取可用模型。",
      ]) as string[],
    }),
  }),
  Object.freeze({
    id: "gemini",
    name: "Gemini",
    vendor: "Google",
    accountName: "Google 账号",
    loginUrl: "https://gemini.google.com/",
    loginCommand: "gemini",
    loginHint: "打开 Gemini 官方登录页登录 Google 账号；本机 CLI 授权运行 gemini。",
    api: Object.freeze({
      providerId: "gemini",
      name: "Gemini API",
      baseUrl: GEMINI_OPENAI_BASE,
      keyLabel: "Gemini API Key",
      keyUrl: "https://aistudio.google.com/apikey",
      steps: Object.freeze([
        "打开 aistudio.google.com/apikey，创建一个 Gemini API Key。",
        "复制 Key，粘贴到上方的 API Key 输入框。",
        "接口地址保持 https://generativelanguage.googleapis.com/v1beta/openai。",
      ]) as string[],
    }),
  }),
  Object.freeze({
    id: "kimi",
    name: "Kimi",
    vendor: "Moonshot",
    accountName: "Kimi 账号",
    loginUrl: "https://www.kimi.com/",
    loginCommand: "kimi login",
    loginHint: "打开 Kimi 官方登录页登录；本机 CLI 授权运行 kimi login。",
    api: Object.freeze({
      providerId: "kimi",
      name: "Kimi API",
      baseUrl: KIMI_API_BASE,
      keyLabel: "Moonshot API Key",
      keyUrl: "https://platform.moonshot.cn/console/api-keys",
      steps: Object.freeze([
        "打开 platform.moonshot.cn → API Keys，创建一个新的 API Key。",
        "复制 Key，粘贴到上方的 API Key 输入框。",
        "接口地址保持 https://api.moonshot.cn，连接后会自动读取可用模型。",
      ]) as string[],
    }),
  }),
  Object.freeze({
    id: "glm",
    name: "GLM",
    vendor: "智谱",
    accountName: "GLM 账号",
    loginUrl: "https://bigmodel.cn/",
    loginCommand: "npx @z_ai/coding-helper",
    loginHint: "打开智谱开放平台登录；GLM Coding Plan 使用 API Key 接入，可运行 npx @z_ai/coding-helper 写入本机配置。",
    api: Object.freeze({
      providerId: "glm",
      name: "GLM Coding Plan API",
      baseUrl: GLM_CODING_BASE,
      keyLabel: "GLM Coding Plan API Key",
      keyUrl: "https://bigmodel.cn/apikey/coding-plan-per",
      steps: Object.freeze([
        "打开 bigmodel.cn → 编程套餐 → 套餐概览，新建一个 Coding Plan 专用 API Key（不要用普通按量 Key）。",
        "复制 Key，粘贴到上方的 API Key 输入框。",
        "接口地址保持 https://open.bigmodel.cn/api/coding/paas/v4（OpenAI 协议端点）。",
      ]) as string[],
    }),
  }),
]);

export function modelAccountPlatform(platformId: unknown): ModelAccountPlatform | undefined {
  return MODEL_ACCOUNT_PLATFORMS.find((platform) => platform.id === platformId);
}

type TomlTable = Record<string, unknown>;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

async function readJsonRecord(path: string): Promise<Record<string, unknown> | undefined> {
  try {
    return asRecord(JSON.parse(await readFile(path, "utf8")));
  } catch {
    return undefined;
  }
}

async function readTomlRecord(path: string): Promise<TomlTable | undefined> {
  try {
    return parseTomlSubset(await readFile(path, "utf8"));
  } catch {
    return undefined;
  }
}

function stripTomlComment(line: string): string {
  let quote: string | undefined;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quote !== undefined) {
      if (char === "\\" && quote === '"') {
        index += 1;
        continue;
      }
      if (char === quote) quote = undefined;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === "#") return line.slice(0, index);
  }
  return line;
}

function parseTomlPath(raw: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: string | undefined;
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index];
    if (quote !== undefined) {
      if (char === "\\" && quote === '"') {
        current += raw[index + 1] ?? "";
        index += 1;
        continue;
      }
      if (char === quote) {
        quote = undefined;
        continue;
      }
      current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === ".") {
      if (current.trim().length > 0) parts.push(current.trim());
      current = "";
      continue;
    }
    current += char;
  }
  if (current.trim().length > 0) parts.push(current.trim());
  return parts;
}

function parseTomlValue(raw: string): unknown {
  const value = raw.trim();
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    try {
      return JSON.parse(value);
    } catch {
      return value.slice(1, -1);
    }
  }
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) return value.slice(1, -1);
  if (value === "true") return true;
  if (value === "false") return false;
  if (/^-?\d+(?:\.\d+)?$/.test(value)) return Number(value);
  if (value.startsWith("[") && value.endsWith("]")) {
    return value.slice(1, -1).split(",").map((entry) => parseTomlValue(entry)).filter((entry) => entry !== undefined);
  }
  return value;
}

/**
 * Parse the small TOML subset the CLI configs use: tables, dotted/quoted keys
 * and scalar values. Arrays of tables (`[[...]]`) are skipped.
 *
 * 解析 CLI 配置使用的 TOML 子集：表、点号/引号键与标量值。表数组（`[[...]]`）跳过。
 */
export function parseTomlSubset(text: string): TomlTable {
  const root: TomlTable = {};
  let target: TomlTable = root;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (line.length === 0) continue;
    if (line.startsWith("[[") && line.endsWith("]]")) continue;
    if (line.startsWith("[") && line.endsWith("]")) {
      const path = parseTomlPath(line.slice(1, -1));
      let cursor: TomlTable = root;
      for (const key of path) {
        const next = asRecord(cursor[key]);
        if (next !== undefined) {
          cursor = next;
        } else {
          const created: TomlTable = {};
          cursor[key] = created;
          cursor = created;
        }
      }
      target = cursor;
      continue;
    }
    const equals = line.indexOf("=");
    if (equals < 0) continue;
    const keyPath = parseTomlPath(line.slice(0, equals));
    if (keyPath.length === 0) continue;
    let cursor: TomlTable = target;
    for (const key of keyPath.slice(0, -1)) {
      const next = asRecord(cursor[key]);
      if (next !== undefined) {
        cursor = next;
      } else {
        const created: TomlTable = {};
        cursor[key] = created;
        cursor = created;
      }
    }
    cursor[keyPath[keyPath.length - 1]!] = parseTomlValue(line.slice(equals + 1));
  }
  return root;
}

/** Normalize an OpenAI-compatible root: strip a trailing slash and a bare `/v1`. 规范化 OpenAI 兼容根地址。 */
export function normalizeOpenAiBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(trimmed)) return "";
  return trimmed.replace(/\/v1$/i, "");
}

function cleanClaudeModelId(raw: string): string {
  return raw.trim().replace(/\[[^\]]*\]$/g, "").replace(/:(?:none|minimal|low|medium|high|xhigh|max|ultra|persistent)$/i, "");
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

function mapAnthropicBaseUrl(raw: string): { baseUrl?: string; reason?: string } {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(trimmed)) return { reason: "配置的端点不是 HTTP(S) 地址，无法导入。" };
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { reason: "配置的端点无法解析，无法导入。" };
  }
  const host = url.hostname.toLowerCase();
  if (isLoopbackHost(host)) return { baseUrl: normalizeOpenAiBaseUrl(trimmed) };
  if (host === "api.anthropic.com") return { baseUrl: ANTHROPIC_API_BASE };
  if (host === "open.bigmodel.cn" || host.endsWith(".bigmodel.cn")) return { baseUrl: GLM_CODING_BASE };
  if (host === "api.z.ai" || host.endsWith(".z.ai")) return { baseUrl: GLM_INTL_CODING_BASE };
  if (host.endsWith("moonshot.cn") || host.endsWith("kimi.com")) {
    return { baseUrl: normalizeOpenAiBaseUrl(trimmed.replace(/\/anthropic$/i, "")) };
  }
  if (/\/anthropic$/i.test(url.pathname.replace(/\/+$/, ""))) {
    return { reason: "配置的是 Anthropic 协议端点，Clone AI 需要 OpenAI 兼容端点；请改用 API Key 或经 Magpie 接入。" };
  }
  return { baseUrl: normalizeOpenAiBaseUrl(trimmed) };
}

function detected(
  platform: ModelAccountPlatformId,
  fields: Omit<DetectedModelAccount, "platform" | "detected">,
): DetectedModelAccount {
  return { platform, detected: true, ...fields };
}

function missing(
  platform: ModelAccountPlatformId,
  subscription: SubscriptionDetection,
  detail?: string,
): DetectedModelAccount {
  return { platform, detected: false, importable: false, subscription, ...(detail === undefined ? {} : { detail }) };
}

async function detectCodex(home: string, env: NodeJS.ProcessEnv): Promise<DetectedModelAccount> {
  const codexHome = asString(env.CODEX_HOME) || join(home, ".codex");
  const auth = await readJsonRecord(join(codexHome, "auth.json"));
  const config = await readTomlRecord(join(codexHome, "config.toml"));
  const apiKey = asString(auth?.OPENAI_API_KEY);
  const oauthToken = asString(asRecord(auth?.tokens)?.access_token);
  const providerId = asString(config?.model_provider);
  const providers = asRecord(config?.model_providers);
  const provider = providerId.length > 0 ? asRecord(providers?.[providerId]) : undefined;
  const providerBase = asString(provider?.base_url);
  const providerToken = asString(provider?.experimental_bearer_token);
  const envKeyName = asString(provider?.env_key);
  const envKey = envKeyName.length > 0 ? asString(env[envKeyName]) : "";
  const providerName = asString(provider?.name) || providerId;
  const model = asString(config?.model);
  const subscription: SubscriptionDetection = oauthToken.length > 0
    ? {
      detected: true,
      importable: true,
      account: "ChatGPT 账号",
      source: "~/.codex/auth.json",
    }
    : { detected: false };

  if (providerBase.length > 0) {
    const baseUrl = normalizeOpenAiBaseUrl(providerBase);
    if (baseUrl.length === 0) {
      return detected("codex", {
        importable: false,
        account: providerName || "Codex CLI",
        source: "~/.codex/config.toml",
        reason: "Codex 配置的模型端点不是 HTTP(S) 地址，无法导入。",
        subscription,
      });
    }
    const token = providerToken || envKey || apiKey;
    return detected("codex", {
      importable: true,
      account: providerName || "Codex CLI",
      source: "~/.codex/config.toml",
      ...(model.length > 0 ? { detail: `模型 ${model}` } : {}),
      baseUrl,
      ...(model.length > 0 ? { model } : {}),
      ...(token.length > 0 ? { apiKey: token } : {}),
      subscription,
    });
  }
  if (apiKey.length > 0) {
    return detected("codex", {
      importable: true,
      account: "OpenAI API Key",
      source: "~/.codex/auth.json",
      baseUrl: OPENAI_API_BASE,
      ...(model.length > 0 && !model.includes("/") ? { model } : {}),
      apiKey,
      subscription,
    });
  }
  return missing("codex", subscription);
}

async function detectClaude(home: string, env: NodeJS.ProcessEnv): Promise<DetectedModelAccount> {
  const claudeDir = join(home, ".claude");
  const settings = await readJsonRecord(join(claudeDir, "settings.json"));
  const settingsEnv = asRecord(settings?.env) ?? {};
  const baseRaw = asString(settingsEnv.ANTHROPIC_BASE_URL) || asString(env.ANTHROPIC_BASE_URL);
  const token = asString(settingsEnv.ANTHROPIC_AUTH_TOKEN)
    || asString(settingsEnv.ANTHROPIC_API_KEY)
    || asString(env.ANTHROPIC_AUTH_TOKEN)
    || asString(env.ANTHROPIC_API_KEY);
  const modelRaw = asString(settingsEnv.ANTHROPIC_MODEL)
    || asString(settingsEnv.ANTHROPIC_DEFAULT_SONNET_MODEL)
    || asString(settingsEnv.ANTHROPIC_DEFAULT_OPUS_MODEL)
    || asString(settingsEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL);
  const credentials = await readJsonRecord(join(claudeDir, ".credentials.json"));
  const oauthToken = asString(asRecord(credentials?.claudeAiOauth)?.accessToken);
  const globalConfig = await readJsonRecord(join(home, ".claude.json"));
  const oauthAccount = asRecord(globalConfig?.oauthAccount);
  const oauthEmail = asString(oauthAccount?.emailAddress);
  const subscription: SubscriptionDetection = oauthToken.length > 0 || oauthEmail.length > 0
    ? {
      detected: true,
      importable: true,
      account: oauthEmail.length > 0 ? `Claude 账号（${oauthEmail}）` : "Claude 账号",
      source: oauthToken.length > 0 ? "~/.claude/.credentials.json" : "~/.claude.json",
    }
    : { detected: false };

  if (baseRaw.length > 0 && token.length > 0) {
    const mapped = mapAnthropicBaseUrl(baseRaw);
    if (mapped.baseUrl === undefined) {
      return detected("claude", {
        importable: false,
        account: "Claude Code",
        source: "~/.claude/settings.json",
        reason: mapped.reason ?? "Claude 配置的端点无法导入。",
        subscription,
      });
    }
    const model = cleanClaudeModelId(modelRaw);
    let host = "";
    try {
      host = new URL(baseRaw).hostname.toLowerCase();
    } catch {
      host = "";
    }
    const account = isLoopbackHost(host)
      ? "Claude Code（自定义端点）"
      : host === "api.anthropic.com"
        ? "Claude API"
        : host.endsWith("bigmodel.cn") || host.endsWith("z.ai")
          ? "GLM Coding Plan"
          : host.endsWith("moonshot.cn") || host.endsWith("kimi.com")
            ? "Kimi API"
            : "Claude Code";
    return detected("claude", {
      importable: true,
      account,
      source: "~/.claude/settings.json",
      ...(model.length > 0 ? { detail: `模型 ${model}` } : {}),
      baseUrl: mapped.baseUrl,
      ...(model.length > 0 ? { model } : {}),
      apiKey: token,
      subscription,
    });
  }
  return missing("claude", subscription);
}

async function detectGemini(home: string, env: NodeJS.ProcessEnv): Promise<DetectedModelAccount> {
  const geminiDir = join(home, ".gemini");
  const settings = await readJsonRecord(join(geminiDir, "settings.json"));
  const settingsEnv = asRecord(settings?.env) ?? {};
  const apiKey = asString(settings?.apiKey)
    || asString(settingsEnv.GEMINI_API_KEY)
    || asString(settingsEnv.GOOGLE_API_KEY)
    || asString(env.GEMINI_API_KEY)
    || asString(env.GOOGLE_API_KEY);
  const oauth = await readJsonRecord(join(geminiDir, "oauth_creds.json"));
  const oauthToken = asString(oauth?.access_token);
  const selectedType = asString(asRecord(asRecord(settings?.security)?.auth)?.selectedType);
  const subscription: SubscriptionDetection = oauthToken.length > 0
    ? {
      detected: true,
      importable: true,
      account: "Google 账号",
      source: "~/.gemini/oauth_creds.json",
    }
    : {
      detected: false,
      ...(selectedType === "oauth-personal" ? { detail: "已选择 Google 账号登录，但尚未完成登录" } : {}),
    };

  if (apiKey.length > 0) {
    return detected("gemini", {
      importable: true,
      account: "Gemini API Key",
      source: "~/.gemini/settings.json",
      baseUrl: GEMINI_OPENAI_BASE,
      apiKey,
      subscription,
    });
  }
  return missing("gemini", subscription);
}

interface KimiProvider {
  name: string;
  type: string;
  baseUrl: string;
  apiKey: string;
}

function kimiProviders(config: TomlTable | undefined, env: NodeJS.ProcessEnv): KimiProvider[] {
  const providers = asRecord(config?.providers);
  if (providers === undefined) return [];
  const list: KimiProvider[] = [];
  for (const [name, raw] of Object.entries(providers)) {
    const entry = asRecord(raw);
    if (entry === undefined) continue;
    const envTable = asRecord(entry.env) ?? {};
    const apiKeyEnv = asString(entry.api_key_env);
    const apiKey = asString(entry.api_key)
      || (apiKeyEnv.length > 0 ? asString(env[apiKeyEnv]) : "")
      || asString(envTable.KIMI_API_KEY)
      || asString(envTable.ANTHROPIC_API_KEY)
      || asString(envTable.OPENAI_API_KEY);
    list.push({
      name,
      type: asString(entry.type),
      baseUrl: asString(entry.base_url) || asString(envTable.KIMI_BASE_URL) || asString(envTable.ANTHROPIC_BASE_URL),
      apiKey,
    });
  }
  return list;
}

function kimiDefaultModel(config: TomlTable | undefined, providerName: string): string {
  const alias = asString(config?.default_model);
  if (alias.length === 0) return "";
  const entry = asRecord(asRecord(config?.models)?.[alias]);
  if (entry === undefined) return "";
  if (asString(entry.provider) !== providerName) return "";
  return asString(entry.model);
}

async function detectKimi(home: string, env: NodeJS.ProcessEnv): Promise<DetectedModelAccount> {
  const kimiHome = asString(env.KIMI_CODE_HOME) || join(home, ".kimi-code");
  const credentialCandidates = [
    [join(kimiHome, "credentials", "kimi-code.json"), "~/.kimi-code/credentials/kimi-code.json"],
    [join(home, ".kimi", "credentials", "kimi-code.json"), "~/.kimi/credentials/kimi-code.json"],
  ] as const;
  let oauthToken = "";
  let oauthSource = "";
  for (const [path, label] of credentialCandidates) {
    const credentials = await readJsonRecord(path);
    const token = asString(credentials?.access_token);
    if (token.length > 0) {
      oauthToken = token;
      oauthSource = label;
      break;
    }
  }
  const subscription: SubscriptionDetection = oauthToken.length > 0
    ? {
      detected: true,
      importable: true,
      account: "Kimi 账号",
      source: oauthSource,
    }
    : { detected: false };
  let config = await readTomlRecord(join(kimiHome, "config.toml"));
  let source = "~/.kimi-code/config.toml";
  if (config === undefined) {
    config = await readTomlRecord(join(home, ".kimi", "config.toml"));
    source = "~/.kimi/config.toml";
  }
  if (config === undefined) return missing("kimi", subscription);
  const providers = kimiProviders(config, env);
  const alias = asString(config?.default_model);
  const defaultProvider = asString(asRecord(asRecord(config?.models)?.[alias])?.provider);
  const ordered = [...providers].sort((left, right) => Number(right.name === defaultProvider) - Number(left.name === defaultProvider));
  for (const provider of ordered) {
    if (provider.baseUrl.length === 0) continue;
    if (provider.type === "openai_responses" || provider.type === "bedrock" || provider.type === "google-genai" || provider.type === "vertexai") continue;
    const mapped = provider.type === "anthropic"
      ? mapAnthropicBaseUrl(provider.baseUrl)
      : { baseUrl: normalizeOpenAiBaseUrl(provider.baseUrl) };
    if (mapped.baseUrl === undefined) continue;
    const model = kimiDefaultModel(config, provider.name);
    return detected("kimi", {
      importable: true,
      account: provider.name.startsWith("managed:") ? "Kimi Code" : provider.name,
      source,
      ...(model.length > 0 ? { detail: `模型 ${model}` } : {}),
      baseUrl: mapped.baseUrl,
      ...(model.length > 0 ? { model } : {}),
      ...(provider.apiKey.length > 0 ? { apiKey: provider.apiKey } : {}),
      subscription,
    });
  }
  return missing("kimi", subscription, "已找到 Kimi Code 配置，但没有可导入的 OpenAI 兼容供应商");
}

interface GlmCandidate {
  account: string;
  source: string;
  baseUrl: string;
  apiKey: string;
  model: string;
}

function glmBaseUrl(raw: string): string | undefined {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(trimmed)) return undefined;
  let host = "";
  try {
    host = new URL(trimmed).hostname.toLowerCase();
  } catch {
    return undefined;
  }
  if (host === "open.bigmodel.cn" || host.endsWith(".bigmodel.cn")) return GLM_CODING_BASE;
  if (host === "api.z.ai" || host.endsWith(".z.ai")) return GLM_INTL_CODING_BASE;
  return undefined;
}

async function detectGlm(home: string, env: NodeJS.ProcessEnv): Promise<DetectedModelAccount> {
  const candidates: GlmCandidate[] = [];
  const claudeSettings = await readJsonRecord(join(home, ".claude", "settings.json"));
  const claudeEnv = asRecord(claudeSettings?.env) ?? {};
  const claudeBase = asString(claudeEnv.ANTHROPIC_BASE_URL);
  const claudeToken = asString(claudeEnv.ANTHROPIC_AUTH_TOKEN) || asString(claudeEnv.ANTHROPIC_API_KEY);
  const claudeGlmBase = glmBaseUrl(claudeBase);
  if (claudeGlmBase !== undefined && claudeToken.length > 0) {
    const modelRaw = asString(claudeEnv.ANTHROPIC_MODEL)
      || asString(claudeEnv.ANTHROPIC_DEFAULT_SONNET_MODEL)
      || asString(claudeEnv.ANTHROPIC_DEFAULT_OPUS_MODEL)
      || asString(claudeEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL);
    candidates.push({
      account: "GLM Coding Plan",
      source: "~/.claude/settings.json",
      baseUrl: claudeGlmBase,
      apiKey: claudeToken,
      model: cleanClaudeModelId(modelRaw),
    });
  }
  const codexHome = asString(env.CODEX_HOME) || join(home, ".codex");
  const codexConfig = await readTomlRecord(join(codexHome, "config.toml"));
  const codexProviderId = asString(codexConfig?.model_provider);
  const codexProvider = asRecord(asRecord(codexConfig?.model_providers)?.[codexProviderId]);
  const codexGlmBase = glmBaseUrl(asString(codexProvider?.base_url));
  const codexToken = asString(codexProvider?.experimental_bearer_token)
    || (asString(codexProvider?.env_key).length > 0 ? asString(env[asString(codexProvider?.env_key)]) : "");
  if (codexGlmBase !== undefined && codexToken.length > 0) {
    candidates.push({
      account: "GLM Coding Plan",
      source: "~/.codex/config.toml",
      baseUrl: codexGlmBase,
      apiKey: codexToken,
      model: asString(codexConfig?.model),
    });
  }
  const kimiHome = asString(env.KIMI_CODE_HOME) || join(home, ".kimi-code");
  const kimiConfig = await readTomlRecord(join(kimiHome, "config.toml"));
  for (const provider of kimiProviders(kimiConfig, env)) {
    const base = glmBaseUrl(provider.baseUrl);
    if (base !== undefined && provider.apiKey.length > 0) {
      candidates.push({
        account: "GLM Coding Plan",
        source: "~/.kimi-code/config.toml",
        baseUrl: base,
        apiKey: provider.apiKey,
        model: kimiDefaultModel(kimiConfig, provider.name),
      });
    }
  }
  for (const [path, source] of [
    [join(home, ".glm", "config.toml"), "~/.glm/config.toml"],
    [join(home, ".config", "glm", "config.toml"), "~/.config/glm/config.toml"],
  ] as const) {
    const config = await readTomlRecord(path);
    if (config === undefined) continue;
    const base = glmBaseUrl(asString(config.base_url) || asString(config.baseUrl));
    const key = asString(config.api_key) || asString(config.apiKey);
    if (base !== undefined && key.length > 0) {
      candidates.push({ account: "GLM", source, baseUrl: base, apiKey: key, model: asString(config.model) });
    }
  }
  const found = candidates[0];
  const subscription: SubscriptionDetection = { detected: false };
  if (found === undefined) return missing("glm", subscription);
  return detected("glm", {
    importable: true,
    account: found.account,
    source: found.source,
    ...(found.model.length > 0 ? { detail: `模型 ${found.model}` } : {}),
    baseUrl: found.baseUrl,
    ...(found.model.length > 0 ? { model: found.model } : {}),
    apiKey: found.apiKey,
    subscription,
  });
}

async function detectPlatform(
  platform: ModelAccountPlatformId,
  options: ModelAccountDetectionOptions,
): Promise<DetectedModelAccount> {
  const env = options.env ?? process.env;
  switch (platform) {
    case "codex":
      return detectCodex(options.home, env);
    case "claude":
      return detectClaude(options.home, env);
    case "gemini":
      return detectGemini(options.home, env);
    case "kimi":
      return detectKimi(options.home, env);
    case "glm":
      return detectGlm(options.home, env);
  }
}

/** Strip internal credential fields before a detection leaves the server. 检测结果离开服务器前移除内部凭据字段。 */
export function publicDetection(detection: DetectedModelAccount): ModelAccountDetection {
  const { apiKey: _apiKey, ...rest } = detection;
  return rest;
}

export async function detectModelAccounts(options: ModelAccountDetectionOptions): Promise<ModelAccountPlatformStatus[]> {
  const detections = await Promise.all(
    MODEL_ACCOUNT_PLATFORMS.map((platform) => detectPlatform(platform.id, options)),
  );
  return MODEL_ACCOUNT_PLATFORMS.map((platform) => ({
    ...platform,
    detection: publicDetection(detections.find((entry) => entry.platform === platform.id)!),
  }));
}

export interface ImportModelAccountResult {
  ok: boolean;
  status?: number;
  error?: string;
  detection?: ModelAccountDetection;
  profile?: ModelProfile;
}

export type ModelAccountImportKind = "api" | "subscription";

export async function importModelAccount(
  platformId: unknown,
  options: ModelAccountDetectionOptions & {
    discover?: typeof fetchProviderModels;
    discoverSubscription?: typeof discoverSubscriptionModels;
    kind?: ModelAccountImportKind;
  },
): Promise<ImportModelAccountResult> {
  const platform = modelAccountPlatform(platformId);
  if (platform === undefined) {
    return { ok: false, status: 400, error: "未知的平台。" };
  }
  const detection = await detectPlatform(platform.id, options);
  const publicView = publicDetection(detection);
  if (options.kind === "subscription") {
    return importSubscriptionAccount(platform, detection, publicView, options);
  }
  if (!detection.detected) {
    return {
      ok: false,
      status: 409,
      error: `未检测到 ${platform.name} 的本机 API 配置。${platform.loginHint}`,
      detection: publicView,
    };
  }
  if (!detection.importable || detection.baseUrl === undefined) {
    return {
      ok: false,
      status: 409,
      error: detection.reason ?? `无法直接导入 ${platform.name} 的本机 API 配置。`,
      detection: publicView,
    };
  }
  let model = detection.model ?? "";
  let models = detection.models ?? [];
  if (models.length === 0) {
    const discover = options.discover ?? fetchProviderModels;
    const discovered = await discover(detection.baseUrl, detection.apiKey);
    if (discovered.ok) {
      models = discovered.models.map((entry) => entry.id);
      if (model.length === 0) model = models[0] ?? "";
    }
  }
  if (model.length === 0) {
    return {
      ok: false,
      status: 502,
      error: `无法从 ${detection.baseUrl} 获取可用模型；请改用 API Key 导入。`,
      detection: publicView,
    };
  }
  const profile: ModelProfile = {
    id: platform.id,
    label: `${platform.name} · ${detection.account || platform.accountName}`,
    baseUrl: detection.baseUrl,
    ...(detection.apiKey === undefined || detection.apiKey.length === 0 ? {} : { apiKey: detection.apiKey }),
    model,
    models: normalizeProfileModels(models, model),
    uses: ["main", "worker"],
    enabled: true,
  };
  return { ok: true, profile, detection: publicView };
}

/**
 * Import an official OAuth login as a subscription profile: the profile stores
 * the provider id and the client reads/refreshes the official CLI credential
 * at call time. Model ids come from the provider's own listing when it has
 * one, otherwise from a small default list.
 *
 * 把官方 OAuth 登录导入为订阅 Profile：Profile 保存提供方 id，客户端在调用时读取/刷新
 * 官方 CLI 凭据。模型 id 优先来自提供方自己的模型列表，否则来自小默认列表。
 */
async function importSubscriptionAccount(
  platform: ModelAccountPlatform,
  detection: DetectedModelAccount,
  publicView: ModelAccountDetection,
  options: ModelAccountDetectionOptions & { discoverSubscription?: typeof discoverSubscriptionModels },
): Promise<ImportModelAccountResult> {
  const subscription = detection.subscription;
  if (!subscription.detected) {
    return {
      ok: false,
      status: 409,
      error: `未检测到 ${platform.name} 的官方账号登录。${platform.loginHint}`,
      detection: publicView,
    };
  }
  if (subscription.importable === false) {
    return {
      ok: false,
      status: 409,
      error: subscription.reason ?? `无法导入 ${platform.name} 的官方账号。`,
      detection: publicView,
    };
  }
  const oauth = platform.id as ModelOAuthProvider;
  const discover = options.discoverSubscription ?? discoverSubscriptionModels;
  const discovered = await discover(oauth, { home: options.home, env: options.env });
  const fallback = SUBSCRIPTION_DEFAULT_MODELS[oauth].map((id) => ({ id }));
  const models = (discovered.ok && discovered.models.length > 0 ? discovered.models : fallback)
    .map((entry) => entry.id)
    .filter((id) => id.length > 0);
  const model = models[0] ?? "";
  if (model.length === 0) {
    return {
      ok: false,
      status: 502,
      error: `无法获取 ${platform.name} 订阅的可用模型。`,
      detection: publicView,
    };
  }
  const profile: ModelProfile = {
    id: platform.id,
    label: `${platform.name} · ${subscription.account || platform.accountName}`,
    baseUrl: SUBSCRIPTION_BASE_URLS[oauth],
    oauth,
    model,
    models: normalizeProfileModels(models, model),
    uses: ["main", "worker"],
    enabled: true,
  };
  return { ok: true, profile, detection: publicView };
}

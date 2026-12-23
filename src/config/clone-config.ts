import { readJsonFile, writeJsonAtomic } from "./json-file.ts";
import { normalizeEffort } from "../workers/effort.ts";
import type { ClonePaths } from "./clone-home.ts";

/**
 * Where one owner-configured model profile may be used.
 * 一个所有者配置的模型 Profile 可以用于哪里。
 */
export type ModelProfileUse = "main" | "worker";

/**
 * One owner-ordered OpenAI-compatible model line. Array order is the
 * escalation order: the first enabled profile is tried first, and a retryable
 * failure before visible output moves to the next one.
 * 一条由所有者排序的 OpenAI 兼容模型线路。数组顺序就是升级顺序：先试第一个已启用
 * Profile，在可见输出之前遇到可重试失败时再切到下一个。
 */
export interface ModelProfile {
  id: string;
  label?: string;
  baseUrl: string;
  model: string;
  apiKey?: string;
  uses?: ModelProfileUse[];
  enabled?: boolean;
}

export const MAX_MODEL_PROFILES = 24;

export interface CloneConfig {
  version: 1;
  locale: "zh-CN" | "en";
  /**
   * Model id for the Main Agent, as the OpenAI-compatible endpoint names it.
   * When omitted, CLONE_AI_NATIVE_MODEL is used; without either, a turn fails.
   * `CLONE_AI_MAIN_MODEL` overrides this for one-off runs.
   * 主 Agent 的模型 id，采用 OpenAI 兼容端点的命名。省略时使用 CLONE_AI_NATIVE_MODEL；
   * 没有两者时回合会失败。`CLONE_AI_MAIN_MODEL` 可覆盖本次运行。
   */
  mainAgentModel?: string;
  /**
   * Reasoning effort for the Main Agent, as the provider spells it. The
   * gateway declares which levels each model offers; the provider stays the
   * authority, so this is a bounded name rather than a fixed list.
   * 主 Agent 的推理强度，采用 Provider 的写法。网关声明每个模型提供哪些档位；
   * Provider 仍是权威，因此这里是受长度限制的名称，而不是固定列表。
   */
  mainAgentEffort?: string;
  /**
   * The OpenAI-compatible endpoint the Main Agent and every native worker call.
   * Stored here so an app launched from Finder — where the environment is
   * empty — still has an endpoint. The environment overrides it for one-off
   * runs; without either, a turn fails and names what is missing.
   * 主 Agent 与所有原生 Worker 调用的 OpenAI 兼容端点。存放在这里，使从 Finder 启动、
   * 环境为空的 App 仍有端点。一次性运行可用环境变量覆盖；两者都没有时，回合会失败并
   * 指明缺什么。
   */
  mainAgentBaseUrl?: string;
  /**
   * Credential for that endpoint. The file is written 0600 and is never
   * returned by the settings API; the environment still wins when set.
   * 该端点的凭据。文件以 0600 写入，设置接口绝不返回它；环境变量设置时仍优先。
   */
  mainAgentApiKey?: string;
  /**
   * Owner-pinned ceiling on concurrent worker executions. Omitted or 0 means
   * auto: the Kernel measures CPU and free memory each time it dispatches.
   * 所有者固定的并发 Worker 上限。省略或 0 表示自动：Kernel 每次派发时测量 CPU 与空闲内存。
   */
  maxConcurrentWorkers?: number;
  /**
   * Owner-pinned ceiling on concurrent Main Agent turns. Omitted or 0 means
   * auto: each turn acquires a slot sampled from CPU, load and free memory.
   * 所有者固定的并发 Main Agent 回合上限。省略或 0 表示自动：每个回合获取一个按 CPU、
   * 负载与空闲内存采样的槽位。
   */
  maxConcurrentMainAgents?: number;
  /**
   * Owner-ordered model routes. When present, enabled profiles replace the
   * single `mainAgentBaseUrl` / `mainAgentModel` route for the Main Agent and
   * workers; the legacy fields stay as the final fallback.
   * 所有者排序的模型路由。存在时，已启用的 Profile 取代 Main Agent 与 Worker 的单一
   * `mainAgentBaseUrl` / `mainAgentModel` 路由；旧字段保留为最后的兜底。
   */
  modelProfiles?: ModelProfile[];
}

export class CloneConfigStore {
  readonly #paths: ClonePaths;
  #writes: Promise<void> = Promise.resolve();

  constructor(paths: ClonePaths) {
    this.#paths = paths;
  }

  async get(): Promise<CloneConfig> {
    const value = await readJsonFile<Partial<CloneConfig>>(this.#paths.configFile);
    return normalizeConfig(value);
  }

  async update(update: Partial<Pick<CloneConfig, "locale" | "mainAgentModel" | "mainAgentEffort" | "mainAgentBaseUrl" | "mainAgentApiKey" | "maxConcurrentWorkers" | "maxConcurrentMainAgents" | "modelProfiles">>): Promise<CloneConfig> {
    const current = await this.get();
    const next = normalizeConfig({ ...current, ...update });
    const write = this.#writes.then(() => writeJsonAtomic(this.#paths.configFile, next));
    this.#writes = write.then(() => undefined, () => undefined);
    await write;
    return next;
  }
}

function normalizeConfig(value: Partial<CloneConfig> | undefined): CloneConfig {
  const mainAgentModel = nonEmpty(value?.mainAgentModel);
  const mainAgentBaseUrl = nonEmpty(value?.mainAgentBaseUrl)?.replace(/\/+$/, "");
  const mainAgentApiKey = nonEmpty(value?.mainAgentApiKey);
  const mainAgentEffort = normalizeEffort(value?.mainAgentEffort);
  const modelProfiles = normalizeModelProfiles(value?.modelProfiles);
  return {
    version: 1,
    locale: value?.locale === "en" ? "en" : "zh-CN",
    ...(mainAgentModel === undefined ? {} : { mainAgentModel }),
    ...(mainAgentBaseUrl === undefined ? {} : { mainAgentBaseUrl }),
    ...(mainAgentApiKey === undefined ? {} : { mainAgentApiKey }),
    ...(mainAgentEffort === undefined ? {} : { mainAgentEffort }),
    ...(typeof value?.maxConcurrentWorkers === "number" && Number.isFinite(value.maxConcurrentWorkers) && value.maxConcurrentWorkers > 0
      ? { maxConcurrentWorkers: Math.trunc(value.maxConcurrentWorkers) }
      : {}),
    ...(typeof value?.maxConcurrentMainAgents === "number" && Number.isFinite(value.maxConcurrentMainAgents) && value.maxConcurrentMainAgents > 0
      ? { maxConcurrentMainAgents: Math.trunc(value.maxConcurrentMainAgents) }
      : {}),
    ...(modelProfiles === undefined ? {} : { modelProfiles }),
  };
}

const PROFILE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * Validate an owner-supplied profile list before it is stored. Returns a
 * human-readable reason instead of silently dropping a malformed route.
 * 在存储前校验所有者提供的 Profile 列表。返回可读原因，而不是静默丢弃畸形路由。
 */
export function validateModelProfiles(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) return "modelProfiles must be an array or null.";
  if (value.length > MAX_MODEL_PROFILES) return `modelProfiles may contain at most ${MAX_MODEL_PROFILES} entries.`;
  const seen = new Set<string>();
  for (let index = 0; index < value.length; index += 1) {
    const entry = value[index];
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      return `modelProfiles[${index}] must be an object.`;
    }
    const record = entry as Record<string, unknown>;
    if (typeof record.id !== "string" || !PROFILE_ID.test(record.id.trim())) {
      return `modelProfiles[${index}].id must be 1-64 characters of letters, digits, dot, underscore or hyphen.`;
    }
    const id = record.id.trim();
    if (seen.has(id)) return `modelProfiles[${index}].id duplicates "${id}".`;
    seen.add(id);
    if (typeof record.baseUrl !== "string" || !/^https?:\/\/[^\s]+$/.test(record.baseUrl.trim())) {
      return `modelProfiles[${index}].baseUrl must start with http:// or https://.`;
    }
    if (typeof record.model !== "string" || record.model.trim().length === 0) {
      return `modelProfiles[${index}].model must be a non-empty string.`;
    }
    if (record.label !== undefined && typeof record.label !== "string") {
      return `modelProfiles[${index}].label must be a string when present.`;
    }
    if (record.apiKey !== undefined && typeof record.apiKey !== "string") {
      return `modelProfiles[${index}].apiKey must be a string when present.`;
    }
    if (record.enabled !== undefined && typeof record.enabled !== "boolean") {
      return `modelProfiles[${index}].enabled must be a boolean when present.`;
    }
    if (record.uses !== undefined) {
      if (!Array.isArray(record.uses) || record.uses.some((use) => use !== "main" && use !== "worker")) {
        return `modelProfiles[${index}].uses may only contain "main" and "worker".`;
      }
    }
  }
  return undefined;
}

/**
 * Normalize a stored profile list: trim fields, drop incomplete entries and
 * keep the owner's order. Keys and URLs are never logged here.
 * 规范化已存储的 Profile 列表：清理字段、丢弃不完整条目并保留所有者顺序。这里绝不记录
 * 密钥或 URL。
 */
export function normalizeModelProfiles(value: unknown): ModelProfile[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const seen = new Set<string>();
  const profiles: ModelProfile[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const id = typeof record.id === "string" ? record.id.trim() : "";
    const baseUrl = typeof record.baseUrl === "string" ? record.baseUrl.trim().replace(/\/+$/, "") : "";
    const model = typeof record.model === "string" ? record.model.trim() : "";
    if (!PROFILE_ID.test(id) || seen.has(id) || !/^https?:\/\/[^\s]+$/.test(baseUrl) || model.length === 0) {
      if (profiles.length >= MAX_MODEL_PROFILES) break;
      continue;
    }
    seen.add(id);
    const label = nonEmpty(record.label);
    const apiKey = nonEmpty(record.apiKey);
    const uses = Array.isArray(record.uses)
      ? [...new Set(record.uses.filter((use): use is ModelProfileUse => use === "main" || use === "worker"))]
      : [];
    profiles.push({
      id,
      baseUrl,
      model,
      ...(label === undefined ? {} : { label }),
      ...(apiKey === undefined ? {} : { apiKey }),
      ...(uses.length === 0 ? {} : { uses }),
      ...(record.enabled === false ? { enabled: false } : {}),
    });
    if (profiles.length >= MAX_MODEL_PROFILES) break;
  }
  return profiles.length === 0 ? undefined : profiles;
}

/** A trimmed non-empty string, or undefined. 去空白后的非空字符串，否则 undefined。 */
function nonEmpty(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

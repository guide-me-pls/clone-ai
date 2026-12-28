/**
 * Owner-ordered model routing for a local-first personal agent.
 *
 * The owner lists model profiles from cheapest/local to strongest; that order
 * is the escalation policy. A call moves to the next profile only when the
 * failure is retryable and happened before visible output. There is no price
 * table and no hidden classifier: what runs and why is deterministic, visible
 * in settings, and recorded per attempt.
 *
 * 面向本地优先个人 Agent 的所有者排序模型路由。
 *
 * 所有者从最便宜/本地到最强列出模型 Profile，这个顺序就是升级策略。只有当失败可重试且
 * 发生在任何可见输出之前，调用才会切到下一个 Profile。没有价格表，也没有隐藏分类器：
 * 实际运行什么、为什么运行是确定性的，在设置中可见，并逐次记录。
 */
import { isRetryableModelError, type AgentModel } from "../agent/loop.ts";
import type { ModelProfile } from "../config/clone-config.ts";
import type { ModelOAuthProvider } from "../integrations/oauth-credentials.ts";

export type ModelRouteUse = "main" | "worker";

/** One resolved endpoint in an owner-ordered route. 所有者排序路由中的一个已解析端点。 */
export interface RouteEndpoint {
  profileId: string;
  baseUrl: string;
  model: string;
  apiKey?: string;
  /** Official subscription provider whose OAuth credential the client reads; omitted means `apiKey`. 客户端读取的官方订阅 OAuth 凭据来源；省略表示使用 `apiKey`。 */
  oauth?: ModelOAuthProvider;
  timeoutMs?: number;
}

/** What one profile attempt did, for usage and audit. 一次 Profile 尝试的结果，供用量与审计使用。 */
export interface ModelRouteAttempt {
  profileId: string;
  model: string;
  outcome: "succeeded" | "failed";
  durationMs: number;
  retryable?: boolean;
  error?: string;
  status?: number;
}

/** One candidate the fallback model can build a client for. 回退模型可为之一构建客户端的候选。 */
export interface ModelRouteCandidate {
  profileId: string;
  model: string;
  createModel(): AgentModel;
}

export interface PersistedEndpoint {
  model?: string;
  baseUrl?: string;
  apiKey?: string;
}

export interface MainRouteInput {
  environment: NodeJS.ProcessEnv;
  persisted: PersistedEndpoint;
  profiles?: readonly ModelProfile[];
  endpoint?: RouteEndpoint;
  explicitModel?: string;
}

export interface WorkerRouteInput {
  environment: NodeJS.ProcessEnv;
  persisted: PersistedEndpoint;
  profiles?: readonly ModelProfile[];
  preferredProfileId?: string;
  timeoutMs?: number;
}

const PROFILE_MODEL_REFERENCE = /^profile::([^:]+)::(.+)$/;

/** Build the composer reference that pins one model on one profile. 生成输入框中钉住某资料某模型的引用。 */
export function profileModelReference(profileId: string, modelId: string): string {
  return `profile::${profileId}::${modelId}`;
}

/** Whether a profile is enabled and may serve this use. 判断 Profile 是否已启用并可承担该用途。 */
export function profileSupportsUse(profile: ModelProfile, use: ModelRouteUse): boolean {
  if (profile.enabled === false) return false;
  return profile.uses === undefined || profile.uses.length === 0 || profile.uses.includes(use);
}

/** Enabled profiles for a use, in the owner's array order. 某用途的已启用 Profile，按所有者数组顺序。 */
export function orderedProfiles(profiles: readonly ModelProfile[] | undefined, use: ModelRouteUse): ModelProfile[] {
  return (profiles ?? []).filter((profile) => profileSupportsUse(profile, use));
}

/** Turn one stored profile into a concrete route endpoint. 把一个已存储 Profile 变成具体路由端点。 */
export function endpointFromProfile(profile: ModelProfile, timeoutMs?: number): RouteEndpoint {
  return {
    profileId: profile.id,
    baseUrl: profile.baseUrl.replace(/\/+$/, ""),
    model: profile.model,
    ...(profile.apiKey === undefined ? {} : { apiKey: profile.apiKey }),
    ...(profile.oauth === undefined ? {} : { oauth: profile.oauth }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  };
}

/** Remove duplicate baseUrl+model pairs while keeping first occurrence. 去重 baseUrl+model，保留首次出现。 */
export function dedupeRouteEndpoints(endpoints: readonly RouteEndpoint[]): RouteEndpoint[] {
  const seen = new Set<string>();
  const result: RouteEndpoint[] = [];
  for (const endpoint of endpoints) {
    const key = `${endpoint.baseUrl.replace(/\/+$/, "")}\u0000${endpoint.model}\u0000${endpoint.oauth ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(endpoint);
  }
  return result;
}

/**
 * Resolve the Main Agent route. Environment endpoints still win as one pinned
 * endpoint, matching the pre-profile behaviour; otherwise enabled main
 * profiles come first and the legacy single endpoint is the final fallback.
 * 解析 Main Agent 路由。环境端点仍作为单一钉住端点优先，与 Profile 出现之前一致；否则
 * 已启用的 main Profile 在前，旧单端点作为最后兜底。
 */
export function resolveMainAgentEndpoints(input: MainRouteInput): { endpoints: RouteEndpoint[]; missing: string[]; pinned: boolean } {
  const timeoutMs = timeoutFromEnvironment(input.environment);
  if (input.explicitModel !== undefined) {
    const match = PROFILE_MODEL_REFERENCE.exec(input.explicitModel);
    if (match !== null) {
      const profile = (input.profiles ?? []).find((entry) => entry.id === match[1] && entry.enabled !== false);
      if (profile !== undefined) {
        return {
          endpoints: [{ ...endpointFromProfile(profile, timeoutMs), model: match[2]! }],
          missing: [],
          pinned: true,
        };
      }
    }
  }
  const envBase = nonEmpty(input.environment.CLONE_AI_NATIVE_BASE_URL);
  const envModel = nonEmpty(input.environment.CLONE_AI_NATIVE_MODEL);
  const envKey = nonEmpty(input.environment.CLONE_AI_NATIVE_API_KEY);
  let endpoints: RouteEndpoint[];
  let pinned = false;
  if (envBase !== undefined || envModel !== undefined) {
    const baseUrl = envBase ?? input.persisted.baseUrl;
    const model = envModel ?? input.persisted.model;
    if (baseUrl === undefined || model === undefined) {
      const missing: string[] = [];
      if (baseUrl === undefined) missing.push("CLONE_AI_NATIVE_BASE_URL");
      if (model === undefined) missing.push("CLONE_AI_NATIVE_MODEL");
      return { endpoints: [], missing, pinned: true };
    }
    const apiKey = envKey ?? input.persisted.apiKey;
    endpoints = [{
      profileId: "environment",
      baseUrl: baseUrl.replace(/\/+$/, ""),
      model,
      ...(apiKey === undefined ? {} : { apiKey }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    }];
    pinned = true;
  } else if (input.endpoint !== undefined) {
    endpoints = [{
      ...input.endpoint,
      baseUrl: input.endpoint.baseUrl.replace(/\/+$/, ""),
      ...(input.endpoint.timeoutMs === undefined && timeoutMs !== undefined ? { timeoutMs } : {}),
    }];
    pinned = true;
  } else {
    endpoints = orderedProfiles(input.profiles, "main").map((profile) => endpointFromProfile(profile, timeoutMs));
    if (input.persisted.baseUrl !== undefined && input.persisted.model !== undefined) {
      endpoints.push({
        profileId: "default",
        baseUrl: input.persisted.baseUrl.replace(/\/+$/, ""),
        model: input.persisted.model,
        ...(input.persisted.apiKey === undefined ? {} : { apiKey: input.persisted.apiKey }),
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      });
    }
    endpoints = dedupeRouteEndpoints(endpoints);
    if (endpoints.length === 0) {
      return { endpoints: [], missing: ["CLONE_AI_NATIVE_BASE_URL", "CLONE_AI_NATIVE_MODEL"], pinned: false };
    }
  }
  if (input.explicitModel !== undefined && input.explicitModel.length > 0) {
    // An explicit composer choice pins one route: silently switching models on
    // a failure would contradict what the owner picked for this turn.
    // 输入框的显式选择钉住单一路由：失败时静默换模型会违背所有者对本回合的选择。
    const first = endpoints[0]!;
    endpoints = [{ ...first, model: input.explicitModel }];
    pinned = true;
  }
  return { endpoints, missing: [], pinned };
}

/**
 * Resolve the worker route. A worker profile may name one `modelProfileId`;
 * that profile goes first, then the remaining worker-capable profiles, then
 * the legacy endpoint. Environment endpoints pin the same way as before.
 * 解析 Worker 路由。Worker Profile 可以指定一个 `modelProfileId`；该 Profile 排第一，
 * 然后是其余可承担 worker 的 Profile，最后是旧端点。环境端点与之前一样钉住路由。
 */
export function resolveWorkerEndpoints(input: WorkerRouteInput): RouteEndpoint[] {
  const timeoutMs = input.timeoutMs ?? timeoutFromEnvironment(input.environment);
  const envBase = nonEmpty(input.environment.CLONE_AI_NATIVE_BASE_URL);
  const envModel = nonEmpty(input.environment.CLONE_AI_NATIVE_MODEL);
  const envKey = nonEmpty(input.environment.CLONE_AI_NATIVE_API_KEY);
  if (envBase !== undefined || envModel !== undefined) {
    const baseUrl = envBase ?? input.persisted.baseUrl;
    const model = envModel ?? input.persisted.model;
    if (baseUrl === undefined || model === undefined) return [];
    const apiKey = envKey ?? input.persisted.apiKey;
    return [{
      profileId: "environment",
      baseUrl: baseUrl.replace(/\/+$/, ""),
      model,
      ...(apiKey === undefined ? {} : { apiKey }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    }];
  }
  const candidates: RouteEndpoint[] = [];
  const profiles = input.profiles ?? [];
  if (input.preferredProfileId !== undefined) {
    const preferred = profiles.find((profile) => profile.id === input.preferredProfileId && profile.enabled !== false);
    if (preferred !== undefined) candidates.push(endpointFromProfile(preferred, timeoutMs));
  }
  for (const profile of orderedProfiles(profiles, "worker")) {
    candidates.push(endpointFromProfile(profile, timeoutMs));
  }
  if (input.persisted.baseUrl !== undefined && input.persisted.model !== undefined) {
    candidates.push({
      profileId: "default",
      baseUrl: input.persisted.baseUrl.replace(/\/+$/, ""),
      model: input.persisted.model,
      ...(input.persisted.apiKey === undefined ? {} : { apiKey: input.persisted.apiKey }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });
  }
  return dedupeRouteEndpoints(candidates);
}

/**
 * An AgentModel that tries each candidate endpoint in owner order. It is used
 * by the native worker; the Main Agent uses the same attempt contract inside
 * its streaming adapter so it can refuse to switch after visible output.
 * 按所有者顺序尝试每个候选端点的 AgentModel。原生 Worker 使用它；Main Agent 在流式
 * 适配器内部使用同一尝试契约，因此可以在已有可见输出后拒绝切换。
 */
export class FallbackAgentModel implements AgentModel {
  readonly #candidates: readonly ModelRouteCandidate[];
  readonly #onAttempt: ((attempt: ModelRouteAttempt) => void) | undefined;

  constructor(
    candidates: readonly ModelRouteCandidate[],
    options: { onAttempt?: (attempt: ModelRouteAttempt) => void } = {},
  ) {
    this.#candidates = candidates;
    this.#onAttempt = options.onAttempt;
  }

  get modelId(): string | undefined { return this.#candidates[0]?.model; }

  async complete(request: Parameters<AgentModel["complete"]>[0]): ReturnType<AgentModel["complete"]> {
    if (this.#candidates.length === 0) throw new Error("No model route is configured.");
    let lastError: unknown;
    for (let index = 0; index < this.#candidates.length; index += 1) {
      const candidate = this.#candidates[index]!;
      const startedAt = Date.now();
      try {
        const reply = await candidate.createModel().complete(request);
        this.#report({
          profileId: candidate.profileId,
          model: candidate.model,
          outcome: "succeeded",
          durationMs: Math.max(0, Date.now() - startedAt),
        });
        return reply;
      } catch (error: unknown) {
        const retryable = isRouteRetryableError(error) && request.signal.aborted !== true;
        this.#report({
          profileId: candidate.profileId,
          model: candidate.model,
          outcome: "failed",
          durationMs: Math.max(0, Date.now() - startedAt),
          retryable,
          error: boundedMessage(error),
          ...(errorStatus(error) === undefined ? {} : { status: errorStatus(error) }),
        });
        lastError = error;
        if (!retryable || index === this.#candidates.length - 1) throw error;
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  #report(attempt: ModelRouteAttempt): void {
    if (this.#onAttempt === undefined) return;
    try {
      this.#onAttempt(attempt);
    } catch {
      // Telemetry must not break the model call. 遥测不能中断模型调用。
    }
  }
}

/**
 * Whether a failed call may move to the next profile. It extends the loop's
 * retry predicate with Node's connection error codes, which `fetch` hides
 * inside `error.cause`.
 * 失败的调用是否可以切到下一个 Profile。它在循环的重试判定上补充 Node 连接错误码，
 * 这些错误码会被 `fetch` 藏在 `error.cause` 里。
 */
export function isRouteRetryableError(error: unknown): boolean {
  if (error instanceof Error && error.name === "AbortError") return false;
  const directCode = errorCode(error);
  const causeCode = error !== null && typeof error === "object" && "cause" in error
    ? errorCode((error as { cause?: unknown }).cause)
    : undefined;
  const code = directCode ?? causeCode;
  if (code !== undefined && ROUTE_ERROR_CODES.has(code)) return true;
  const message = errorMessage(error);
  if (/fetch failed|connection refused|connection reset|socket closed|network error/i.test(message)) return true;
  return isRetryableModelError(error);
}

const ROUTE_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
]);

/** HTTP status carried by a provider error, when any. 错误携带的 HTTP 状态码（若有）。 */
export function errorStatus(error: unknown): number | undefined {
  if (error === null || typeof error !== "object" || !("status" in error)) return undefined;
  const value = Number((error as { status?: unknown }).status);
  return Number.isFinite(value) ? value : undefined;
}

/** A bounded, log-safe error message. 有界、可安全写入日志的错误信息。 */
export function boundedMessage(error: unknown, limit = 240): string {
  const message = errorMessage(error).replace(/\s+/g, " ").trim();
  return message.length <= limit ? message : `${message.slice(0, limit - 1)}…`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): string | undefined {
  if (error === null || typeof error !== "object" || !("code" in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function timeoutFromEnvironment(environment: NodeJS.ProcessEnv): number | undefined {
  const raw = nonEmpty(environment.CLONE_AI_NATIVE_TIMEOUT_MS);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
}

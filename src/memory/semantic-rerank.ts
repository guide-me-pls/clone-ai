/**
 * Model-assisted semantic rerank for explicit memory recall.
 *
 * The model acts ONLY as a selector over a wide lexical candidate pool — it
 * never writes memory content. Output is validated against pool indices and
 * every returned line is rendered from the stored entry, so semantic matching
 * cannot invent facts. Any failure, timeout, or missing endpoint falls back to
 * the strict lexical recall result.
 * 显式记忆召回的模型辅助语义重排：模型只在宽词法候选池上做“选择”，绝不撰写记忆内容。
 * 输出按池内序号严格校验，每一行渲染都来自库中真实条目，因此语义匹配不会编造事实。
 * 任何失败、超时或未配置端点都干净退回严格词法召回结果。
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { readPersistedMainAgentEndpoint } from "../main-agent/native-runtime.ts";
import { readNativeMainAgentEndpoint } from "../main-agent/native-runtime.ts";

/** Default hard timeout for one rerank call; on expiry we use lexical order. 单次重排默认硬超时；超时即退回词法顺序。 */
export const DEFAULT_RERANK_TIMEOUT_MS = 8_000;
/** Default candidate pool size sent to the reranker. 默认交给重排器的候选池大小。 */
export const DEFAULT_RERANK_POOL_SIZE = 40;
/** Default minimum overlap ratio for building the internal candidate pool (never shown raw). 内部候选池默认最小重叠率（绝不原样展示）。 */
export const DEFAULT_RERANK_POOL_MIN_RATIO = 0.06;

const WEEKDAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

/**
 * Formats a recall date tag with weekday while preserving the `[YYYY-MM-DD]`
 * prefix used by existing callers and tests, e.g. `[2023-11-07] Mon`.
 * 生成带星期的召回日期标签，同时保留原有 `[YYYY-MM-DD]` 前缀（如 `[2023-11-07] Mon`）。
 */
export function formatRecallDateTag(iso: string | undefined): string {
  if (typeof iso !== "string" || iso.length < 10) return "";
  const day = iso.slice(0, 10);
  const ms = Date.parse(`${day}T12:00:00.000Z`);
  if (!Number.isFinite(ms)) return `[${day}]`;
  return `[${day}] ${WEEKDAY_SHORT[new Date(ms).getUTCDay()]}`;
}

/**
 * Extracts 1-based model-picked candidate indices into validated 0-based pool
 * positions, dropping out-of-range, non-integer, and duplicate values.
 * 把模型输出的 1 起始候选序号解析为去重、范围合法的 0 起始池下标，剔除越界、非整数与重复值。
 */
export function parseRerankIndices(raw: string, poolLength: number): number[] {
  const text = String(raw ?? "").trim();
  if (text.length === 0) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    const objMatch = text.match(/\{[\s\S]*\}/);
    const arrMatch = text.match(/\[[\s\S]*\]/);
    const candidate = objMatch?.[0] ?? arrMatch?.[0];
    if (candidate === undefined) return [];
    try { parsed = JSON.parse(candidate); } catch { return []; }
  }
  const list: unknown = Array.isArray(parsed)
    ? parsed
    : (parsed !== null && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>).ranked)
      ? (parsed as Record<string, unknown>).ranked
      : undefined);
  if (!Array.isArray(list)) return [];
  const out: number[] = [];
  for (const item of list) {
    if (typeof item !== "number" || !Number.isInteger(item)) continue;
    if (item < 1 || item > poolLength) continue;
    const zero = item - 1;
    if (!out.includes(zero)) out.push(zero);
  }
  return out;
}

export interface RerankCandidateLike {
  memory: {
    id: string;
    summary: string;
    content?: string;
    type: string;
    sensitivity: string;
    status: string;
    speaker?: string;
    createdAt?: string;
    unresolved?: boolean;
  };
  score: number;
}

export interface RerankCompletionOptions {
  /** Model id for the reranker. 重排器使用的模型 id。 */
  model?: string;
  /** Injected completion for deterministic tests or custom routing. 测试或自定义路由注入的补全函数。 */
  complete?: (prompt: { system: string; user: string; model?: string; temperature: number }) => Promise<string>;
  /** Hard timeout in milliseconds. 硬超时毫秒数。 */
  timeoutMs?: number;
}

const RERANK_SYSTEM_PROMPT = "You are a retrieval reranker for long-term personal memory. Select and rank candidates that are relevant to answering the question: include indirect paraphrases, related events, and background facts. Speaker attribution matters: when the question asks what a specific person did, said, bought or likes, strongly prefer lines spoken BY that person, and only include other speakers' lines if they clearly describe that person's action or directly answer the question (do not include unrelated stories about other people just because a keyword overlaps). Do not invent ids. Rank the most directly relevant, correctly-attributed items first. Return ONLY a JSON object: {\"ranked\": [<integer indices>]}, using the 1-based candidate numbers ordered most relevant first.";

/** Token usage reported by a rerank completion call. 重排补全调用返回的 token 用量。 */
export interface RerankUsage {
  modelCalls: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

/** Zeroed accumulator for rerank token usage. 重排 token 用量的零值累加器。 */
export function emptyRerankUsage(): RerankUsage {
  return { modelCalls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 };
}

/** Result of a rerank completion that also carries provider token usage. 携带 Provider token 用量的重排补全结果。 */
export interface RerankCompletionResult {
  text: string;
  usage?: RerankUsage;
}

const rerankUsageScope = new AsyncLocalStorage<RerankUsage>();

/**
 * Runs `fn` with an active rerank token-usage accumulator. Every nested
 * `completeRerankPromptWithUsage` call (turn-start prefetch, tool-internal
 * semantic/window rerank, retries on 200 responses) adds its provider token
 * usage into `acc` automatically.
 * 在 `fn` 作用域内启用重排 token 用量累加器：内部所有嵌套重排调用（回合预注入、工具内重排）
 * 都会把 Provider 上报的 token 用量自动计入 `acc`。
 */
export function runWithRerankUsageTracking<T>(acc: RerankUsage, fn: () => Promise<T>): Promise<T> {
  return rerankUsageScope.run(acc, fn);
}

/**
 * Default completion against the configured endpoint (env first, persisted config
 * as fallback). Never passes a custom `temperature` when omitted for unknown
 * gateways; for Kimi gateways that require temperature=1, sets 1 explicitly.
 * 对已配置端点的默认补全（环境变量优先、持久配置兜底）。对强制 temperature=1 的 Kimi 网关显式设 1。
 */
export async function completeRerankPrompt(
  prompt: { system: string; user: string; model?: string; temperature: number },
  options: { baseUrl?: string; apiKey?: string; timeoutMs?: number } = {},
): Promise<string> {
  return (await completeRerankPromptWithUsage(prompt, options)).text;
}

/**
 * Same as `completeRerankPrompt` but also returns the provider's token usage
 * so benchmarks and runtime accounting can include rerank cost honestly.
 * 与 `completeRerankPrompt` 相同，但额外返回 Provider 上报的 token 用量，便于如实核算重排成本。
 */
export async function completeRerankPromptWithUsage(
  prompt: { system: string; user: string; model?: string; temperature: number },
  options: { baseUrl?: string; apiKey?: string; timeoutMs?: number } = {},
): Promise<RerankCompletionResult> {
  const baseUrl = (options.baseUrl ?? "").replace(/\/+$/, "");
  if (baseUrl.length === 0) throw new Error("rerank baseUrl is not configured");
  const model = prompt.model ?? "";
  if (model.length === 0) throw new Error("rerank model is not configured");
  const timeoutMs = options.timeoutMs ?? DEFAULT_RERANK_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const res = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(options.apiKey === undefined ? {} : { authorization: `Bearer ${options.apiKey}` }),
        },
        body: JSON.stringify({
          model,
          temperature: prompt.temperature,
          ...(attempt === 0 ? { reasoning_effort: "low", response_format: { type: "json_object" } } : {}),
          max_tokens: 2048,
          stream: false,
          messages: [
            { role: "system", content: prompt.system },
            { role: "user", content: prompt.user },
          ],
        }),
        signal: controller.signal,
      });
      if (res.status === 400 && attempt === 0) continue;
      if (!res.ok) throw new Error(`rerank endpoint HTTP ${res.status}`);
      const body = await res.json() as {
        choices?: Array<{ message?: { content?: string | null } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
      };
      const promptTokens = Math.max(0, Math.round(body.usage?.prompt_tokens ?? 0));
      const completionTokens = Math.max(0, Math.round(body.usage?.completion_tokens ?? 0));
      const totalTokens = Math.max(0, Math.round(body.usage?.total_tokens ?? (promptTokens + completionTokens)));
      const usage: RerankUsage = { modelCalls: 1, promptTokens, completionTokens, totalTokens };
      const active = rerankUsageScope.getStore();
      if (active !== undefined) {
        active.modelCalls += usage.modelCalls;
        active.promptTokens += usage.promptTokens;
        active.completionTokens += usage.completionTokens;
        active.totalTokens += usage.totalTokens;
      }
      return { text: body.choices?.[0]?.message?.content ?? "", usage };
    }
    throw new Error("rerank endpoint rejected request");
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Resolves the endpoint used for semantic rerank, in priority order:
 * explicit CLONE_AI_RECALL_RERANK_* env, then CLONE_AI_NATIVE_* env, then the
 * persisted main endpoint in config.json. Returns undefined when none exists.
 * 解析语义重排端点优先级：显式 `CLONE_AI_RECALL_RERANK_*` 环境变量，其次 `CLONE_AI_NATIVE_*`，
 * 最后 `config.json` 中持久化的主端点；都没有则返回 undefined。
 */
export async function resolveRerankEndpoint(
  dataDirectory: string,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<{ baseUrl: string; model: string; apiKey?: string; timeoutMs: number; temperature: number } | undefined> {
  const localMagpieDefault = "http://127.0.0.1:3425";
  const envBase = environment.CLONE_AI_RECALL_RERANK_BASE_URL?.trim() || environment.MAGPIE_GATEWAY_URL?.trim();
  const envModel = environment.CLONE_AI_RECALL_RERANK_MODEL?.trim();
  const native = readNativeMainAgentEndpoint(environment);
  const persisted = await readPersistedMainAgentEndpoint(dataDirectory);
  const configuredBase = envBase || native.endpoint?.baseUrl || persisted.baseUrl;
  const baseUrl = (configuredBase ?? localMagpieDefault).replace(/\/+$/, "");
  let model = envModel || native.endpoint?.model || persisted.model;
  if (model === undefined && (baseUrl === localMagpieDefault || baseUrl === "http://localhost:3425")) {
    try {
      const probe = await fetch(`${baseUrl}/v1/models`, { signal: AbortSignal.timeout(1500) });
      if (probe.ok) model = "my-provider/moonshotai/kimi-k3.2-flash";
    } catch {
      return undefined;
    }
  }
  if (baseUrl === undefined || model === undefined) return undefined;
  const apiKey = environment.CLONE_AI_RECALL_RERANK_API_KEY ?? native.endpoint?.apiKey ?? persisted.apiKey;
  const rawTimeout = Number(environment.CLONE_AI_RECALL_RERANK_TIMEOUT_MS ?? DEFAULT_RERANK_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout >= 500 ? rawTimeout : DEFAULT_RERANK_TIMEOUT_MS;
  const temperature = /kimi/i.test(model) ? 1 : 0;
  return {
    baseUrl: baseUrl.replace(/\/+$/, ""),
    model,
    ...(apiKey === undefined ? {} : { apiKey }),
    timeoutMs,
    temperature,
  };
}

/**
 * Ranks candidates via model selection. Only non-secret, active entries are
 * shown to the model. Returns reordered candidates (model picks first in order,
 * then unranked pool items). On error/timeout/unparseable output returns the
 * original pool order unchanged.
 * 通过模型选择给候选排序：只有非 secret、active 的条目会进入提示词。返回重排后的候选
 * （模型选中的按序在前，未选中的按原池序补后）。出错、超时或输出不可解析时原样返回池顺序。
 */
export async function rerankCandidatesWithModel<T extends RerankCandidateLike>(
  queryText: string,
  candidates: readonly T[],
  options: RerankCompletionOptions = {},
): Promise<T[]> {
  const result = await selectWithModelRerank(queryText, candidates, options);
  return result.ordered;
}

/**
 * Same model selection as rerankCandidatesWithModel, but also reports whether
 * the model actually produced a valid ranking (`applied`). Callers use
 * `applied === false` to fall back to STRICT lexical recall rather than showing
 * the wide candidate pool raw.
 * 与 `rerankCandidatesWithModel` 相同的模型选择，但额外返回模型是否真正给出了有效排序（`applied`）。
 * 调用方在 `applied === false` 时退回严格词法召回，而不是把宽候选池原样展示给主模型。
 */
export async function selectWithModelRerank<T extends RerankCandidateLike>(
  queryText: string,
  candidates: readonly T[],
  options: RerankCompletionOptions = {},
): Promise<{ ordered: T[]; picked: T[]; applied: boolean }> {
  const eligible = candidates.filter((c) => c.memory.sensitivity !== "secret" && c.memory.status === "active");
  if (eligible.length === 0) return { ordered: [], picked: [], applied: false };
  const lines = eligible.map((c, i) => {
    const date = formatRecallDateTag(c.memory.createdAt) || "";
    const speaker = c.memory.speaker && c.memory.speaker !== "owner" ? c.memory.speaker : "owner";
    const raw = (c.memory.content?.trim() || c.memory.summary).replace(/\s+/g, " ");
    const body = raw.length <= 360 ? raw : `${raw.slice(0, 260)} … ${raw.slice(-95)}`;
    return `[${i + 1}] (speaker: ${speaker}) ${date} ${body}`.replace(/\s{2,}/g, " ");
  });
  const userPrompt = `Question: ${queryText}\n\nCandidates (1-${eligible.length}):\n${lines.join("\n")}`;
  try {
    const model = options.model ?? "default";
    const temperature = /kimi/i.test(model) ? 1 : 0;
    const call = options.complete !== undefined
      ? options.complete({ system: RERANK_SYSTEM_PROMPT, user: userPrompt, ...(options.model === undefined ? {} : { model: options.model }), temperature })
      : Promise.reject(new Error("no rerank completion configured"));
    const timeoutMs = options.timeoutMs ?? DEFAULT_RERANK_TIMEOUT_MS;
    let timer: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("rerank timeout")), timeoutMs);
    });
    const raw = await Promise.race([call, timeoutPromise]).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    });
    const indices = parseRerankIndices(raw, eligible.length);
    if (indices.length === 0) return { ordered: [...eligible], picked: [], applied: false };
    const picked = new Set(indices);
    const rest = eligible.map((_, i) => i).filter((i) => !picked.has(i));
    return {
      ordered: [...indices.map((i) => eligible[i]!), ...rest.map((i) => eligible[i]!)],
      picked: indices.map((i) => eligible[i]!),
      applied: true,
    };
  } catch {
    return { ordered: [...eligible], picked: [], applied: false };
  }
}

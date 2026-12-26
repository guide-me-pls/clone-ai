/**
 * In-worker model guard: real-time token metering, budget circuit breaker before each
 * provider call, and AsyncLocalStorage-scoped dynamic effort override for adaptive escalation.
 * Worker 模型防护：实时 Token 计量、每次请求前的预算熔断，以及基于 AsyncLocalStorage 隔离的自适应强度覆盖。
 */
import { AsyncLocalStorage } from "node:async_hooks";

import type { AgentModel, AgentModelRequest, AgentModelResponse } from "../agent/loop.ts";
import { LiveUsageMeter } from "./live-meter.ts";
import { estimateTokenCostUsd, normalizePricingTable, type PricingTable } from "./pricing.ts";
import { loadAutonomyConfig } from "./autonomy-controller.ts";

export class AutonomyBudgetExceededError extends Error {
  constructor(reason: string) {
    // Avoid retryable keywords (timeout/429/5xx) so loop retry never re-issues paid calls after trip.
    // 错误信息刻意避开可重试关键词（timeout/429/5xx），防止预算熔断后重试继续烧钱。
    super(`Autonomy budget exceeded: unattended mode auto-disabled (${reason})`);
    this.name = "AutonomyBudgetExceededError";
  }
}

export interface WorkerEffortContext {
  /** Returns a reasoning effort override (e.g. "high") or undefined to use worker default. 返回推理强度覆盖值（如 "high"），或返回 undefined 使用 Worker 默认值。 */
  currentEffort: () => string | undefined;
}

export const workerEffortStorage = new AsyncLocalStorage<WorkerEffortContext>();

export function ambientWorkerEffortResolver(): string | undefined {
  return workerEffortStorage.getStore()?.currentEffort();
}

const meters = new Map<string, LiveUsageMeter>();
function meterFor(home: string): LiveUsageMeter {
  let m = meters.get(home);
  if (!m) {
    m = new LiveUsageMeter(home);
    meters.set(home, m);
  }
  return m;
}

let cachedPricing: PricingTable = {};
let lastPricingLoadAt = 0;

async function pricingTable(): Promise<PricingTable> {
  const now = Date.now();
  if (Object.keys(cachedPricing).length > 0 && now - lastPricingLoadAt < 120_000) return cachedPricing;
  lastPricingLoadAt = now;
  try {
    const base = (process.env.CLONE_AI_NATIVE_BASE_URL ?? process.env.CLONE_AI_MAIN_BASE_URL ?? "http://127.0.0.1:3425").replace(/\/$/, "");
    const res = await fetch(`${base}/models`, { signal: AbortSignal.timeout(2_000) });
    if (res.ok) {
      const body = await res.json() as { data?: unknown };
      const table = normalizePricingTable(body.data);
      if (Object.keys(table).length > 0) cachedPricing = table;
    }
  } catch {
    // Fallback pricing applies when gateway catalog is unreachable.
    // 网关目录不可达时使用兜底价格。
  }
  return cachedPricing;
}

const windowUsageCache = new Map<string, { atMs: number; tokens: number; cost: number }>();

function bumpWindowCache(home: string, deltaTokens: number, deltaCost: number): void {
  const c = windowUsageCache.get(home);
  if (c) {
    c.tokens += deltaTokens;
    c.cost += deltaCost;
    c.atMs = Date.now();
  }
}

async function currentWindowUsage(home: string, windowHours: number): Promise<{ tokens: number; cost: number }> {
  const now = Date.now();
  const cached = windowUsageCache.get(home);
  if (cached && now - cached.atMs < 1_500) return { tokens: cached.tokens, cost: cached.cost };
  const snap = await meterFor(home).snapshot(now, windowHours * 3600_000, {});
  const value = { tokens: snap.workerTokens, cost: snap.workerCostUsd };
  windowUsageCache.set(home, { ...value, atMs: now });
  return value;
}

/** Pre-check used before issuing a model HTTP request. Throws AutonomyBudgetExceededError when tripped/over budget. 发起模型 HTTP 请求前的预检；已熔断或超出预算时抛出 AutonomyBudgetExceededError。 */
export async function assertAutonomyBudgetAllowed(dataDirectory: string | undefined, isUnattended: boolean): Promise<void> {
  if (dataDirectory === undefined) return;
  // Fast read of persisted autonomy.json (written atomically by controller).
  // 快速读取持久化的 autonomy.json（由控制器原子写入）。
  const { readFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  let raw: { enabled?: boolean; tripped?: boolean; autoDisabledReason?: string } = {};
  try {
    raw = JSON.parse(await readFile(join(dataDirectory, "autonomy.json"), "utf8")) as typeof raw;
  } catch {
    return; // No autonomy state file => never block legacy or benchmark workers.
  }
  if (raw.tripped === true) {
    throw new AutonomyBudgetExceededError(String(raw.autoDisabledReason ?? "budget limit reached"));
  }
  const config = await loadAutonomyConfig(dataDirectory);
  if (config.enabled || isUnattended) {
    const usage = await currentWindowUsage(dataDirectory, config.windowHours);
    if (usage.tokens >= config.maxTokensPerWindow || usage.cost >= config.maxCostUsdPerWindow) {
      const reason = usage.tokens >= config.maxTokensPerWindow
        ? `Token 用量达到预算上限（实时已用 ${usage.tokens.toLocaleString()} / 上限 ${config.maxTokensPerWindow.toLocaleString()}）`
        : `估算费用达到预算上限（实时已用 $${usage.cost.toFixed(2)} / 上限 $${config.maxCostUsdPerWindow.toFixed(2)}）`;
      // Atomically trip unattended OFF on disk immediately so parallel workers & next restarts stop at once.
      // 立即原子落盘自动关闭标记：其它并行 Worker 与重启后的守护进程无需等 tick 即刻停止消耗。
      try {
        const { writeFile, rename } = await import("node:fs/promises");
        const { readFileSync } = await import("node:fs");
        const file = join(dataDirectory, "autonomy.json");
        const currentRaw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
        if (currentRaw.tripped !== true) {
          currentRaw.enabled = false;
          currentRaw.tripped = true;
          currentRaw.autoDisabledReason = reason;
          const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
          await writeFile(tmp, JSON.stringify(currentRaw), { mode: 0o600 });
          await rename(tmp, file);
        }
      } catch {
        // Persist best-effort; local throw still stops this worker.
        // 尽力持久化；即使失败，本地抛错仍会停止这个 Worker。
      }
      throw new AutonomyBudgetExceededError(reason);
    }
  }
}

export function wrapWorkerModelWithAutonomyGuard(input: {
  baseModel: AgentModel;
  dataDirectory?: string;
  sessionId: string;
  modelId?: string;
  isUnattended: boolean;
  onUsage?: (tokens: number) => void;
}): AgentModel {
  let round = 0;
  return {
    async complete(request: AgentModelRequest): Promise<AgentModelResponse> {
      await assertAutonomyBudgetAllowed(input.dataDirectory, input.isUnattended);
      const response = await input.baseModel.complete(request);
      round += 1;
      const usage = response.usage;
      if (usage !== undefined && input.dataDirectory !== undefined) {
        const inputTokens = Math.max(0, usage.inputTokens ?? (usage.totalTokens ?? 0) - (usage.outputTokens ?? 0));
        const outputTokens = Math.max(0, usage.outputTokens ?? 0);
        const cachedInputTokens = Math.max(0, usage.cachedInputTokens ?? 0);
        const totalDelta = inputTokens + outputTokens;
        input.onUsage?.(totalDelta);
        const atMs = Date.now();
        const exposedModel = (input.baseModel as unknown as { modelId?: string }).modelId;
        const modelId = input.modelId ?? exposedModel ?? "unknown";
        const table = await pricingTable();
        const cost = estimateTokenCostUsd(modelId, { inputTokens, outputTokens, cachedInputTokens }, table);
        bumpWindowCache(input.dataDirectory, totalDelta, cost);
        void meterFor(input.dataDirectory).recordWorkerCall({
          callKey: `${input.sessionId}:r${round}`,
          modelId,
          inputTokens,
          outputTokens,
          cachedInputTokens,
          atMs,
          windowMs: 7 * 24 * 3600_000,
          pricing: table,
        }).catch(() => undefined);
      }
      return response;
    },
  };
}

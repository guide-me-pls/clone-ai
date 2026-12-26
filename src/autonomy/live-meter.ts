/**
 * Real-time per-model-call usage meter persisted on disk with process-wide serialization.
 * 实时逐次模型调用用量计量：磁盘持久化 + 进程内串行写入锁，避免并发 Worker 丢账。
 */
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { writeJsonAtomic } from "../config/json-file.ts";
import { estimateTokenCostUsd, type PricingTable } from "./pricing.ts";

const METER_FILE = "autonomy-meter.json";
const RETENTION_MS = 7 * 24 * 3600_000;
const MAX_ENTRIES = 20_000;

export interface MeterEntry {
  key: string;
  atMs: number;
  modelId?: string;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  costUsd: number;
}

interface MeterFile {
  version: 1;
  entries: MeterEntry[];
}

// Process-wide write chain per file path so concurrent workers never lose updates.
// 按文件路径串行化所有读写操作，防止并行 Worker 同时读改写相互覆盖。
const chains = new Map<string, Promise<unknown>>();

function enqueue<T>(filePath: string, work: () => Promise<T>): Promise<T> {
  const prev = chains.get(filePath) ?? Promise.resolve();
  const next = prev.then(work, work);
  chains.set(filePath, next.then(() => undefined, () => undefined));
  return next;
}

async function readMeter(filePath: string): Promise<MeterFile> {
  try {
    const raw = JSON.parse(await readFile(filePath, "utf8")) as Partial<MeterFile>;
    if (raw.version !== 1 || !Array.isArray(raw.entries)) return { version: 1, entries: [] };
    const entries = raw.entries.filter((entry): entry is MeterEntry =>
      entry !== null && typeof entry === "object"
      && typeof entry.key === "string" && Number.isFinite(entry.atMs)
      && Number.isFinite(entry.inputTokens) && Number.isFinite(entry.outputTokens),
    );
    return { version: 1, entries };
  } catch {
    return { version: 1, entries: [] };
  }
}

export interface LiveUsageSnapshot {
  workerTokens: number;
  workerCostUsd: number;
  modelCalls: number;
  byRun: Record<string, number>;
}

export class LiveUsageMeter {
  readonly #filePath: string;

  constructor(dataDirectory: string) {
    this.#filePath = join(dataDirectory, METER_FILE);
  }

  async recordWorkerCall(input: {
    callKey: string;
    runId?: string;
    modelId?: string;
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens?: number;
    atMs: number;
    windowMs: number;
    pricing: PricingTable;
  }): Promise<void> {
    await enqueue(this.#filePath, async () => {
      await mkdir(dirname(this.#filePath), { recursive: true }).catch(() => undefined);
      const meter = await readMeter(this.#filePath);
      const cutoff = input.atMs - Math.max(input.windowMs, RETENTION_MS);
      const retained = meter.entries.filter((entry) => entry.atMs >= cutoff && entry.key !== input.callKey).slice(-MAX_ENTRIES + 1);
      const cached = Math.max(0, Math.min(input.cachedInputTokens ?? 0, input.inputTokens));
      const cost = estimateTokenCostUsd(input.modelId, {
        inputTokens: Math.max(0, input.inputTokens),
        outputTokens: Math.max(0, input.outputTokens),
        cachedInputTokens: cached,
      }, input.pricing);
      retained.push({
        key: input.callKey,
        atMs: input.atMs,
        ...(input.modelId === undefined ? {} : { modelId: input.modelId }),
        inputTokens: Math.max(0, Math.trunc(input.inputTokens)),
        outputTokens: Math.max(0, Math.trunc(input.outputTokens)),
        cachedInputTokens: Math.trunc(cached),
        costUsd: cost,
      });
      await writeJsonAtomic(this.#filePath, { version: 1, entries: retained } satisfies MeterFile);
    });
  }

  async snapshot(nowMs: number, windowMs: number, _pricing: PricingTable): Promise<LiveUsageSnapshot> {
    return enqueue(this.#filePath, async () => {
      const meter = await readMeter(this.#filePath);
      const since = nowMs - windowMs;
      let workerTokens = 0;
      let workerCostUsd = 0;
      let modelCalls = 0;
      const byRun: Record<string, number> = {};
      for (const entry of meter.entries) {
        if (entry.atMs < since || entry.atMs > nowMs + 60_000) continue;
        workerTokens += Math.max(0, entry.inputTokens) + Math.max(0, entry.outputTokens);
        workerCostUsd += Number.isFinite(entry.costUsd) ? entry.costUsd : 0;
        modelCalls += 1;
        const key = entry.key;
        const sep = key.indexOf(":");
        if (sep > 0) {
          const sessionPart = key.slice(0, sep);
          byRun[sessionPart] = (byRun[sessionPart] ?? 0) + entry.inputTokens + entry.outputTokens;
        }
      }
      return { workerTokens, workerCostUsd: Number(workerCostUsd.toFixed(6)), modelCalls, byRun };
    });
  }
}

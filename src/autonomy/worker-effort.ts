/**
 * AsyncLocalStorage-scoped reasoning-effort override for the adaptive
 * escalation path.
 * 自适应升级路径使用的、按 AsyncLocalStorage 隔离的推理强度覆盖。
 */
import { AsyncLocalStorage } from "node:async_hooks";

export interface WorkerEffortContext {
  /** Returns a reasoning effort override (e.g. "high") or undefined to use worker default. 返回推理强度覆盖值（如 "high"），或返回 undefined 使用 Worker 默认值。 */
  currentEffort: () => string | undefined;
}

export const workerEffortStorage = new AsyncLocalStorage<WorkerEffortContext>();

export function ambientWorkerEffortResolver(): string | undefined {
  return workerEffortStorage.getStore()?.currentEffort();
}

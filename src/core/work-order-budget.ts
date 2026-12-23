/**
 * The duration ceiling of one Worker WorkOrder.
 *
 * Thirty minutes was chosen while a model call finished in seconds. With the
 * current evaluation model an individual call can take 100–300 s on a large
 * prompt: in the MiniMax-M4 real-task replay, two cases were cancelled at the
 * 30-minute turn deadline while the Worker was still editing, and 79 of 551
 * calls exceeded 30 s. The ceiling stays a catastrophic safety limit, not a
 * task budget, so an owner or a benchmark can raise it through
 * CLONE_AI_WORK_ORDER_MAX_DURATION_MS without editing code.
 *
 * 一个 Worker WorkOrder 的时长上限。
 *
 * 30 分钟是在单次模型调用几秒结束的时代选的。用当前的评估模型，大提示词下单次调用可达
 * 100–300 秒：在 MiniMax-M4 真实任务回放中，两个案例在 30 分钟回合期限被取消时 Worker
 * 仍在编辑，551 次调用中有 79 次超过 30 秒。这个上限仍是极端安全边界，而不是任务预算，
 * 因此所有者或 benchmark 可以通过 CLONE_AI_WORK_ORDER_MAX_DURATION_MS 提高它，而无需改代码。
 */
export const DEFAULT_WORK_ORDER_MAX_DURATION_MS = 30 * 60_000;

export function workOrderMaxDurationMs(environment: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(environment.CLONE_AI_WORK_ORDER_MAX_DURATION_MS);
  return Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : DEFAULT_WORK_ORDER_MAX_DURATION_MS;
}

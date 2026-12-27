/**
 * The optional duration ceiling of one Worker WorkOrder.
 *
 * There is no default time ceiling. The owner rejected time limits as useless
 * after long Workers were cut off mid-work first at thirty minutes and then at
 * two hours; the model decides when the work is complete. An explicit
 * `CLONE_AI_WORK_ORDER_MAX_DURATION_MS` remains available for benchmarks or a
 * cautious owner; without it a WorkOrder carries no `maxDurationMs` and the
 * Worker arms no abort timer.
 *
 * 一个 Worker WorkOrder 的可选时长上限。
 *
 * 默认不设时间上限。长 Worker 先在 30 分钟、后在 2 小时被中途切断后，所有者认为时间限制
 * 没有作用并要求取消；何时完成由模型决定。显式的 `CLONE_AI_WORK_ORDER_MAX_DURATION_MS`
 * 仍可供 benchmark 或谨慎的所有者使用；没有设置时 WorkOrder 不带 `maxDurationMs`，Worker
 * 也不武装中止计时器。
 */
export function workOrderMaxDurationMs(environment: NodeJS.ProcessEnv = process.env): number | undefined {
  const raw = Number(environment.CLONE_AI_WORK_ORDER_MAX_DURATION_MS);
  return Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : undefined;
}

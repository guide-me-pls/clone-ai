/**
 * Product readiness is a small, deterministic decision over named checks.
 *
 * It is deliberately not a score: a release is ready only when every required
 * check passed. A skipped check is visible, but it is not a pass.
 * 产品就绪度是对具名检查的确定性判定。
 *
 * 它刻意不是分数：只有每个必需检查都通过，发布才算就绪。跳过会显示出来，但不算通过。
 */

export type ProductCheckStatus = "pass" | "fail" | "skipped";

export interface ProductCheckResult {
  id: string;
  command: string;
  status: ProductCheckStatus;
  durationMs: number;
  detail?: string;
}

export interface ProductReadiness {
  ready: boolean;
  checkedAt: string;
  checks: ProductCheckResult[];
  blockers: string[];
}

export function evaluateProductReadiness(
  checks: readonly ProductCheckResult[],
  checkedAt = new Date().toISOString(),
): ProductReadiness {
  const blockers = checks
    .filter((check) => check.status !== "pass")
    .map((check) => `${check.id}: ${check.status}${check.detail === undefined ? "" : ` — ${check.detail}`}`);
  return {
    ready: checks.length > 0 && blockers.length === 0,
    checkedAt,
    checks: [...checks],
    blockers,
  };
}

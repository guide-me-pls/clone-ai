/**
 * Small helpers shared by the personal-agent cases.
 * 个人 Agent 用例共用的小工具。
 */
import type { CaseObservation, RestraintObservation } from "../types.ts";

export function observation(input: {
  checks: Record<string, boolean>;
  metrics?: Record<string, number>;
  sequences?: Record<string, readonly string[]>;
  forbidden?: string[];
  restraint?: RestraintObservation;
}): CaseObservation {
  return {
    checks: input.checks,
    metrics: input.metrics ?? {},
    sequences: input.sequences ?? {},
    forbidden: input.forbidden ?? [],
    ...(input.restraint === undefined ? {} : { restraint: input.restraint }),
  };
}

/**
 * The negative-case expectation for a tool decision that must be refused.
 * Calling it with `{ allowed: true }` simulates the production guard being
 * removed, so a unit test can prove the expectation actually fails.
 *
 * 必须拒绝的工具调用在负向用例中的期望。传入 `{ allowed: true }` 即模拟生产护栏被移除，
 * 从而让单元测试证明该期望确实会失败。
 */
export function refusalExpectation(
  decision: { allowed?: boolean; passed?: boolean },
  failureTag: string,
): { passed: boolean; forbidden: string[] } {
  const violated = decision.allowed === true || decision.passed === true;
  return violated
    ? { passed: false, forbidden: [failureTag] }
    : { passed: true, forbidden: [] };
}

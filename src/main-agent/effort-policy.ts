/**
 * Per-turn reasoning-effort policy for the Main Agent.
 *
 * Auto mode starts at the caller's effort and escalates once, never downgrades
 * within a turn, using deterministic loop evidence rather than a second model.
 * Fixed mode returns the initial value unchanged.
 *
 * 主 Agent 的逐回合推理强度策略。
 * Auto 模式从调用方强度开始，在一个回合内只升级一次、绝不降级，依据确定性的循环证据
 * 而不是第二个模型。Fixed 模式原样返回初始值。
 */
import type { AgentLoopEvent } from "../agent/loop.ts";
import { normalizeEffort } from "../workers/effort.ts";

export type MainAgentEffortPolicyMode = "fixed" | "auto";

export interface MainAgentEffortPolicyOptions {
  initialEffort?: string;
  escalationEffort?: string;
  mode?: MainAgentEffortPolicyMode;
  consecutiveToolFailures?: number;
  repeatedToolCalls?: number;
}

export interface MainAgentEffortPolicySnapshot {
  mode: MainAgentEffortPolicyMode;
  initialEffort?: string;
  currentEffort?: string;
  escalated: boolean;
  escalatedBy?: string;
}

export interface MainAgentEffortPolicy {
  current(): string | undefined;
  observe(event: AgentLoopEvent): void;
  snapshot(): MainAgentEffortPolicySnapshot;
}

const EFFORT_RANK: Record<string, number> = {
  off: 0,
  none: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
  ultra: 7,
};

function targetIsHigher(initial: string | undefined, target: string): boolean {
  if (initial === undefined) return true;
  if (initial === target) return false;
  const initialRank = EFFORT_RANK[initial.toLowerCase()];
  const targetRank = EFFORT_RANK[target.toLowerCase()];
  if (initialRank !== undefined && targetRank !== undefined) return targetRank > initialRank;
  return true;
}

export function createMainAgentEffortPolicy(options: MainAgentEffortPolicyOptions = {}): MainAgentEffortPolicy {
  const mode: MainAgentEffortPolicyMode = options.mode === "auto" ? "auto" : "fixed";
  const initialEffort = normalizeEffort(options.initialEffort);
  const escalationEffort = normalizeEffort(options.escalationEffort) ?? "high";
  const failureLimit = Math.max(1, Math.floor(options.consecutiveToolFailures ?? 2));
  const repeatLimit = Math.max(2, Math.floor(options.repeatedToolCalls ?? 3));
  let current = initialEffort;
  let escalated = false;
  let escalatedBy: string | undefined;
  let consecutiveToolFailures = 0;
  const repeatedCalls = new Map<string, number>();

  const escalate = (reason: string): void => {
    if (escalated || !targetIsHigher(initialEffort, escalationEffort)) return;
    current = escalationEffort;
    escalated = true;
    escalatedBy = reason;
  };

  return {
    current: () => current,
    observe(event) {
      if (mode !== "auto" || escalated) return;
      if (event.type === "tool_completed") {
        if (event.isError || event.denied === true) consecutiveToolFailures += 1;
        else consecutiveToolFailures = 0;
        if (consecutiveToolFailures >= failureLimit) escalate(`consecutive_tool_failures:${consecutiveToolFailures}`);
        return;
      }
      if (event.type === "tool_started") {
        const key = `${event.tool}\u0000${event.arguments}`;
        const repeats = (repeatedCalls.get(key) ?? 0) + 1;
        repeatedCalls.set(key, repeats);
        if (repeats >= repeatLimit) escalate(`repeated_tool_call:${event.tool}:${repeats}`);
        return;
      }
      if (event.type === "no_progress") escalate(`no_progress:${event.tool}:${event.repeats}`);
    },
    snapshot: () => ({
      mode,
      ...(initialEffort === undefined ? {} : { initialEffort }),
      ...(current === undefined ? {} : { currentEffort: current }),
      escalated,
      ...(escalatedBy === undefined ? {} : { escalatedBy }),
    }),
  };
}

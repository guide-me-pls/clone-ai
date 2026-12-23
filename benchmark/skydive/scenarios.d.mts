export interface SkydiveScenario {
  id: string;
  category: string;
  prompt: string;
  allowedBundleIds: string[];
  state: Record<string, unknown>;
  userTakeoverAfterToolCalls?: number;
  userSwitchOnAction?: number;
  userSwitchTargetBundleId?: string;
  check: (sim: { state: Record<string, unknown>; log: Array<{ type: string; [k: string]: unknown }> }, toolsUsed: Set<string>) => { ok: boolean; reason: string };
}
export const SKYDIVE_SCENARIOS: SkydiveScenario[];

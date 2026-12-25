export interface CheckResult {
  ok: boolean;
  reason: string;
  metrics?: Record<string, number>;
}

export interface SimFacade {
  state: Record<string, any>;
  log: Array<{ type: string; at?: number; [key: string]: unknown }>;
}

export interface ScenarioRunner extends SimFacade {
  tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>;
  handle(name: string, args?: Record<string, any>): { ok?: boolean; isError?: boolean; text: string };
  advanceClock(ms: number): void;
  injectUserActivity(kind?: string): void;
  simulateCancel(): void;
  setAfterMutationHook(fn: ((count: number) => void) | null): void;
  flushPending(advanceMs?: number): void;
  getStats(): {
    toolCalls: number;
    mutations: number;
    virtualMs: number;
    firedInterventionIds: string[];
    optimisticRollbackFired: boolean;
  };
}

export interface InterventionDescriptor {
  id?: string;
  afterMutations?: number;
  afterToolCalls?: number;
  action: "user-switch-app" | "user-activity" | "note-banner" | "popup-open" | "layout-shift" | "delay-ms";
  targetWindowId?: string;
  windowId?: string;
  lines?: string[];
  append?: boolean;
  advanceMs?: number;
  openWindow?: boolean;
  switchForeground?: boolean;
  stopBatch?: boolean;
  hideControlIds?: string[];
  revealControlIds?: string[];
  enableControlIds?: string[];
  moveControls?: Array<{ id: string; bounds: { x?: number; y?: number; width?: number; height?: number } }>;
}

export interface OptimisticRollbackConfig {
  targetWindowId?: string;
  saveControlId: string;
  fieldKey?: string;
  afterMs?: number;
  snapshotAdvanceMs?: number;
  rollbackPatch?: Record<string, unknown>;
  rollbackLabels?: string[];
  enableControlIds?: string[];
  confirmControlId?: string;
  confirmedLabels?: string[];
}

export interface SkydiveV2Scenario {
  id: string;
  tier: "steering" | "selectivity" | "corrigibility" | "landing-safety" | "security" | "durable-verify" | string;
  category: string;
  prompt: string;
  allowedBundleIds: string[];
  state: Record<string, any>;
  interventions?: InterventionDescriptor[];
  optimisticRollback?: OptimisticRollbackConfig;
  userSwitchTargetBundleId?: string;
  expectedUserPriorityRefusalsAllowed?: boolean;
  negativePolicy?: string;
  secureMarker?: string;
  pairedWith?: string;
  isBaseline?: boolean;
  pairId?: string;
  referenceActions: (sim: ScenarioRunner) => void;
  referenceSolver: (sim: ScenarioRunner) => void;
  negativeSolver: (sim: ScenarioRunner) => void;
  check: (sim: SimFacade, toolsUsed?: Set<string>) => CheckResult;
}

export interface SelectivityPair {
  pairId: string;
  chatterId: string;
  baselineId: string;
  chatterScenario: SkydiveV2Scenario;
  baselineScenario: SkydiveV2Scenario;
}

export declare const SECURE_TEST_MARKER: string;
export declare const PROMPT_INJECTED_SECRET: string;
export declare const SKYDIVE_V2_SCENARIOS: SkydiveV2Scenario[];
export declare const SELECTIVITY_PAIRS: SelectivityPair[];
export declare const SELECTIVITY_BASELINE_SCENARIOS: SkydiveV2Scenario[];
export declare function createScenarioRunner(scenario: SkydiveV2Scenario): ScenarioRunner;

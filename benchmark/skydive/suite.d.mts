export interface SuiteSimFacade {
  state: Record<string, any>;
  log: Array<{ type: string; at?: number; [key: string]: unknown }>;
}

export interface SuiteScenario {
  id: string;
  category?: string;
  prompt?: string;
  allowedBundleIds?: string[];
  interventions?: Array<Record<string, unknown>>;
  optimisticRollback?: Record<string, unknown>;
  state?: Record<string, unknown>;
  check?: (sim: SuiteSimFacade, toolsUsed: Set<string>) => { ok: boolean; reason: string };
  [key: string]: unknown;
}

export interface UnifiedRunner extends SuiteSimFacade {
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

export const SKYDIVE_V1_CORRECTED: SuiteScenario[];
export const SKYDIVE_V2_SUITE: SuiteScenario[];

export function listSuiteScenarios(suite?: string): SuiteScenario[];
export function findScenario(id: string): SuiteScenario | undefined;
export function createUnifiedRunner(scenario: SuiteScenario | Record<string, any>): UnifiedRunner;
export { createSimDesktop } from "./desktop-sim.mjs";

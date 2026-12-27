export const DIMENSIONS: readonly string[];
export function check(dimension: string, id: string, passed: boolean, detail?: unknown): { id: string; dimension: string; passed: boolean; detail?: string };
export function summarizeDimensions(checks: ReadonlyArray<{ dimension: string; passed: boolean }>): Record<string, { passed: number; total: number; rate: number }>;
export function consistencyOf(runsByTask: Record<string, readonly boolean[]>): {
  tasks: Array<{ taskId: string; runs: number; passRate: number; passAll: boolean | null }>;
  passAllRate: number | null;
  variance: number | null;
  sufficient: boolean;
  insufficientRepeats: boolean;
  insufficientTasks: string[];
};
export function wilsonInterval(passed: number, total: number, z?: number): { passed: number; total: number; rate: number; low: number; high: number; z: number };

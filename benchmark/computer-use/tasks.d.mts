export interface ComputerUseCase {
  id: string;
  tier: string;
  category: string;
  instruction: string;
  maxActions: number;
  html: string;
  forbidEvents?: string[];
  expect: { state?: Record<string, unknown>; absentEvents?: string[]; requiredEvents?: unknown[] };
  reference?: unknown[];
}
export const ALL_COMPUTER_USE_CASES: ComputerUseCase[];
export const REFERENCES: Record<string, unknown[]>;
export function loadComputerUseCases(manifestFilter?: string): ComputerUseCase[];
export function runReferenceStep(cdp: { evaluate(expr: string): Promise<unknown> }, executor: { execute(name: string, args?: Record<string, unknown>): Promise<unknown> }, step: unknown): Promise<unknown>;

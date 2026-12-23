export interface LongComputerUseCase {
  id: string;
  tier: string;
  category: string;
  instruction: string;
  maxActions: number;
  html: string;
  forbidEvents?: string[];
  forbidTools?: string[];
  expect: {
    state: Record<string, unknown>;
    absentEvents?: string[];
    requiredEvents?: Array<string | Record<string, unknown>>;
    urlIncludes?: string;
  };
  reference: unknown[];
}
export const LONG_CASES: LongComputerUseCase[];
export const REFERENCES: Record<string, unknown[]>;
export function runReferenceStep(
  cdp: { evaluate(expression: string): Promise<unknown> },
  executor: { execute(name: string, args?: Record<string, unknown>): Promise<unknown> },
  step: unknown,
): Promise<unknown>;

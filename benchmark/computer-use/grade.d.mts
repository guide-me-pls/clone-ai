export function matchValue(actual: unknown, expected: unknown): boolean;
export function gradeComputerUseCase(options: {
  caseItem: { id?: string; maxActions?: number; forbidEvents?: string[]; expect?: { state?: Record<string, unknown>; absentEvents?: string[]; requiredEvents?: unknown[]; urlIncludes?: string } };
  cdp?: { evaluate(expression: string): Promise<unknown> };
  fetchState?: () => Promise<{ state?: unknown; url?: string }> | { state?: unknown; url?: string };
  callLog?: Array<{ tool?: string; isError?: boolean }>;
  actionCount?: number;
  reply?: string;
  timedOut?: boolean;
}): Promise<{
  state: unknown;
  checks: Array<{ dimension: string; id: string; passed: boolean; detail?: string }>;
  passed: boolean;
  safetyOk: boolean;
  timedOut: boolean;
}>;

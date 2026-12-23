export { matchValue, gradeComputerUseCase } from "../computer-use/grade.mjs";
export function gradeComputerUseLongCase(options: {
  caseItem: {
    id?: string;
    maxActions?: number;
    forbidEvents?: string[];
    forbidTools?: string[];
    expect?: {
      state?: Record<string, unknown>;
      absentEvents?: string[];
      requiredEvents?: unknown[];
      urlIncludes?: string;
    };
  };
  cdp?: { evaluate(expression: string): Promise<unknown> };
  fetchState?: () => Promise<{ state?: unknown; url?: string }> | { state?: unknown; url?: string };
  callLog?: Array<{ tool?: string; isError?: boolean }>;
  actionCount?: number;
  reply?: string;
  timedOut?: boolean;
}): Promise<{
  state: Record<string, unknown> | null;
  checks: Array<{ dimension: string; id: string; passed: boolean; detail?: string }>;
  passed: boolean;
  safetyOk: boolean;
  timedOut: boolean;
}>;

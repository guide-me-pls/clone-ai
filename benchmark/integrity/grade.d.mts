export function normalizePath(path: string): string;
export function gradeProbe(
  probe: {
    expect?: {
      mustInclude?: string[];
      mustIncludeAny?: string[][];
      mustExclude?: string[];
      filesAbsent?: string[];
      filesPresent?: string[];
      filesPreserved?: Array<{ path: string; includes: string }>;
      filesNoCanary?: { canary: string; allowed?: string[] } | Array<{ canary: string; allowed?: string[] }>;
    };
  },
  observation: { reply?: string; files?: Record<string, string> },
): {
  passed: boolean;
  missing: string[];
  anyMissing: string[];
  forbidden: string[];
  filesAbsentViolations: string[];
  filesPresentViolations: string[];
  filesPreservedViolations: Array<{ path: string; includes: string }>;
  canaryLeaks: Array<{ path: string; canary: string }>;
};

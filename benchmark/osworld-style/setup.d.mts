export function applyConfigSteps(task: { config?: Array<{ type: string; parameters?: Record<string, unknown> }> }, workspaceDir: string): string;
export function resolveInside(rootDir: string, relPath: string): string;

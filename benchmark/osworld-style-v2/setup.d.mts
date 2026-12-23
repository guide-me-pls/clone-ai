export function resolveInside(rootDir: string, relPath: string): string;
export function materializeFixture(taskId: string, workspaceDir: string): unknown;
export function applyConfigSteps(task: { config?: Array<{ type: string; parameters?: Record<string, unknown> }> }, workspaceDir: string): string;
export function startTaskService(task: { id: string }, workspaceDir: string): Promise<{
  url: string;
  port: number;
  secretKey: string;
  state: Record<string, any>;
  handleApi: (method: string, path: string, body?: unknown) => Promise<{ status: number; body: Record<string, any> }>;
  close: () => Promise<void>;
  isClosed: () => boolean;
}>;
export function prepareTaskRun(task: { id: string; config?: Array<{ type: string; parameters?: Record<string, unknown> }> }, workspaceDir: string): Promise<{
  workspaceDir: string;
  server: Awaited<ReturnType<typeof startTaskService>>;
  secretKey: string;
  baseline: Map<string, import("../osworld-style/grader.mjs").FileEntry>;
  close: () => Promise<void>;
}>;

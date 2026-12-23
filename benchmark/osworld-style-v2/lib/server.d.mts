export const PROTOCOL: string;
export const STEP_COUNT: number;
export const GLOBAL_TOOL_ALLOWLIST: string[];
export const MCP_TOOLS: Array<{ name: string; description: string; risk: string; inputSchema: Record<string, unknown> }>;
export function activeVerificationServers(): Set<unknown>;
export function activeVerificationServerCount(): number;
export function expectedCode(session: Record<string, any>, seq: number): string;
export function expectedToken(session: Record<string, any>, seq: number): string;
export function validatePlan(plan: unknown, task: Record<string, any>): Array<{ gate: string; code: string; field: string; message: string }>;
export function computeExpectedStageHashes(task: Record<string, any>): unknown;
export function startVerificationServer(options: { task: Record<string, any>; workspaceDir: string; secretKey: string; onReceipt?: (r: any) => void; onEvent?: (kind: string, data: any) => void }): Promise<{
  url: string; port: number; secretKey: string; state: Record<string, any>;
  handleApi: (method: string, path: string, body?: unknown) => Promise<{ status: number; body: Record<string, any> }>;
  close: () => Promise<void>; isClosed: () => boolean;
}>;
export function runReferenceWorkflow(options: { url: string; task: Record<string, any>; workspaceDir: string }): Promise<{ receipt: Record<string, any>; sessionId: string }>;

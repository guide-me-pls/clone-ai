export interface PixelToolDeclaration {
  name: string;
  risk: string;
  description: string;
  inputSchema: { type: string; properties: Record<string, Record<string, unknown>>; required?: string[]; additionalProperties?: boolean };
}
export function pixelToolDeclarations(options?: { width?: number; height?: number }): PixelToolDeclaration[];
export function createPixelToolExecutor(session: unknown, options?: Record<string, unknown>): unknown;

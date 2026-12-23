export function parseUsageWindow(text: string, startMs: number, endMs: number, requestTag?: string): Array<{ at: number; served: string }>;
export function readMagpieUsageWindow(path: string, startMs: number, endMs: number, requestTag?: string): Promise<Array<{ at: number; served: string }>>;
export function summarizeUpstreamMix(rows: Array<{ at: number; served: string }>): { totalRequests: number; servedCounts: Record<string, number> };
export function upstreamMixWarning(a: { totalRequests: number; servedCounts: Record<string, number> }, b: { totalRequests: number; servedCounts: Record<string, number> }): string | null;

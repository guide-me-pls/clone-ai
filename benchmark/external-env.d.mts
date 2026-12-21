export function externalEnv(extra?: Record<string, string | undefined>, source?: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
export function prepareCodexHome(options: { model: string; effort?: string; baseUrl?: string; catalog?: string }): Promise<{ home: string; cleanup: () => Promise<void> }>;
export function redactLocalPaths<T>(value: T): T;

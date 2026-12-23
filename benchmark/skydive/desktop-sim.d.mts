export function createSimDesktop(initialScenario: { state: Record<string, unknown>; allowedBundleIds?: string[] }): {
  state: Record<string, unknown>;
  log: Array<{ type: string; [k: string]: unknown }>;
  tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>;
  advanceClock(ms: number): void;
  setAfterMutationHook(fn: (count: number) => void): void;
  injectUserActivity(kind?: string): void;
  handle(name: string, args?: Record<string, unknown>): { text: string; isError?: boolean; ok?: boolean };
};

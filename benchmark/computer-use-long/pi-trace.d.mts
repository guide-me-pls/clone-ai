export interface PiTraceSummary {
  mode: string;
  eventCount: number;
  unparsedLines: number;
  turnCount: number;
  compactionEventCount: number;
  stopReasons: string[];
  usages: Array<{ input: number | null; output: number | null; cacheRead: number | null; cacheWrite: number | null }>;
  assistantTexts: string[];
  thinkingTexts: string[];
  toolResults: Array<{ toolCallId?: string; toolName?: string; isError: boolean; durationMs: number | null; imageCount: number; imageMimeTypes: Array<string | null>; text: string }>;
  stderrTail: string;
}

export function compactPiContent(content: unknown): Array<Record<string, unknown>>;
export function compactPiEvent(event: Record<string, unknown>): Record<string, unknown>;
export function parsePiJsonStream(stdoutText: string, stderrText?: string): PiTraceSummary;

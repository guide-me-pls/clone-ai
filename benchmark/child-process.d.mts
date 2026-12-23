export interface ChildOutcome {
  code: number | null;
  output: string;
  timedOut: boolean;
  error?: string;
}

export function runChildToEnd(
  child: NodeJS.EventEmitter & {
    stdout?: NodeJS.ReadableStream | null;
    stderr?: NodeJS.ReadableStream | null;
    kill(signal?: NodeJS.Signals): boolean;
    unref?(): void;
  },
  options: { timeoutMs: number; tailChars?: number },
): Promise<ChildOutcome>;

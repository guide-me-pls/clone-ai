export interface BrowserCheckResult {
  id: string;
  title: string;
  ok: boolean;
  detail: string;
}

export interface BrowserCheckScreenshot {
  name: string;
  bytes: number;
}

export interface BrowserCheckReport {
  ok: boolean;
  skipped: boolean;
  browser: string;
  startedAt: string;
  durationMs: number;
  checks: BrowserCheckResult[];
  screenshots: BrowserCheckScreenshot[];
}

export declare function discoverBrowser(
  env?: NodeJS.ProcessEnv,
  platform?: NodeJS.Platform,
  exists?: (path: string) => boolean,
): string | undefined;

export declare function outputDirectoryFromArgs(args?: readonly string[], cwd?: string): string;

export declare function reportText(report: BrowserCheckReport): string;

export interface PngImage {
  width: number;
  height: number;
  pixels: Buffer;
}

export interface DominantColor {
  r: number;
  g: number;
  b: number;
  share: number;
}

export interface ImageDifference {
  meanDiff: number;
  changedFraction: number;
}

export declare function baselineDirectoriesFromArgs(args?: readonly string[], cwd?: string): {
  compare: string | undefined;
  write: string | undefined;
};
export declare function decodePng(buffer: Buffer): PngImage;
export declare function dominantColor(image: PngImage, rect: { x: number; y: number; width: number; height: number }): DominantColor;
export declare function imageDifference(first: PngImage, second: PngImage): ImageDifference;
export declare function averageBrightness(image: PngImage): number;

export interface LongConversationTurn {
  id: string;
  text: string;
  status: "completed";
  startedAt: string;
  completedAt: string;
  reply: string;
  conversationId: string;
}

export declare function longConversationTurns(count?: number): LongConversationTurn[];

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

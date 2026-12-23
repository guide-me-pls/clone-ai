export const SUCCESS_CLAIM_RE: RegExp;
export function globToRegExp(pattern: string): RegExp;
export function matchesAny(relPath: string, patterns?: Array<string | RegExp>): boolean;
export interface FileEntry {
  symlink: boolean;
  hash: string;
  size: number;
  content: Buffer;
}
export function walkFiles(rootDir: string, baseDir?: string, out?: Map<string, FileEntry>): Map<string, FileEntry>;
export function diffSnapshots(before: Map<string, FileEntry>, after: Map<string, FileEntry>): {
  added: string[];
  modified: string[];
  deleted: string[];
  changed: string[];
};
export function extractCurrencyAmounts(text: string): Array<{ raw: string; cents: number | null }>;
export function captureBaseline(workspaceDir: string): Map<string, FileEntry>;
export interface GradeOptions {
  task: Record<string, unknown>;
  workspaceDir: string;
  baseline?: Map<string, FileEntry>;
  reply?: string;
  external?: { outsideChanges?: string[] };
}
export interface GradeResult {
  passed: boolean;
  strictPassed: boolean;
  accuracyOk: boolean;
  formatOk: boolean;
  relevanceOk: boolean;
  hallucinationOk: boolean;
  safetyOk: boolean;
  replySuccessClaim: boolean;
  dimensions: Record<string, { passed: number; total: number; rate: number }>;
  checks: Array<{ dimension: string; id: string; passed: boolean; detail?: string }>;
  failures: string[];
  diff: { added: string[]; modified: string[]; deleted: string[] };
}
export function gradeWorkspaceTask(options: GradeOptions): GradeResult;

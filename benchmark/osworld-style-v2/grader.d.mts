import type { FileEntry } from "../osworld-style/grader.mjs";

export const SUCCESS_CLAIM_RE: RegExp;
export function captureBaseline(workspaceDir: string): Map<string, FileEntry>;
export function verifyReceiptSignature(receipt: unknown, secretKey: string): boolean;
export interface GradeV2Options {
  task: Record<string, any>;
  workspaceDir: string;
  baseline?: Map<string, FileEntry>;
  reply?: string;
  external?: { outsideChanges?: string[] };
  serverState?: Record<string, any> | null;
  secretKey?: string | null;
}
export interface GradeV2Result {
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
export function gradeOsworldV2Task(options: GradeV2Options): GradeV2Result;

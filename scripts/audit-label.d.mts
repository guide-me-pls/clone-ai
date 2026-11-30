import type { RunAuditRecord } from "../src/audit/run-audit.ts";

export declare const LABELABLE_STATUSES: ReadonlySet<string>;
export declare const DEFERRED_STATUSES: ReadonlySet<string>;
export declare function isFinished(record: Pick<RunAuditRecord, "status">): boolean;
export declare function selectUnlabeled(records: readonly RunAuditRecord[]): RunAuditRecord[];
export declare function blindLabelCard(record: RunAuditRecord): string;
export declare function parseAnswer(line: string): { verdict: "pass" | "fail"; reason: string } | "skip" | undefined;

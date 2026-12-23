export function startTaskServer(cases?: Array<{ id: string; html: string }>): Promise<{
  port: number;
  urlFor(caseItem: { id: string }): string;
  close(): Promise<void>;
}>;
export function parseVerifyArgs(argv: string[]): { suite?: string; manifestPath?: string; onlyIds?: Set<string> };
export function selectLongCases(options?: {
  suite?: string;
  manifestPath?: string;
  onlyIds?: Set<string> | string[];
}): { cases: Array<{ id: string; html: string }>; datasetName: string; datasetVersion: string };

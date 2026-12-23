export const SUITE_NAME: string;
export const SUITE_VERSION: string;
export const DATASET_SPLIT: string;
export interface OsworldTask {
  id: string;
  snapshot: string;
  instruction: string;
  source: string;
  provenance: { type: string; upstreamSchema: string; upstreamTextCopied: boolean; issue: number };
  category: string;
  difficulty: string;
  difficultyLabel: string;
  bucket: string;
  fixed: boolean;
  datasetSplit: string;
  tags: string[];
  related_apps: string[];
  split: string;
  config: Array<{ type: string; parameters: Record<string, unknown> }>;
  evaluator: {
    postconfig: unknown[];
    func: string;
    result: { type: string; path: string };
    expected: { type: string; allowChanges: string[]; expectedTargets: string[]; rules: Array<Record<string, unknown>> };
    options: Record<string, unknown>;
  };
}
export function loadSpecs(): Array<Record<string, unknown>>;
export function toOsworldTask(spec: Record<string, unknown>, index: number): OsworldTask;
export function loadOsworldManifest(manifestPath: string): { name: string; version: string; tasks: OsworldTask[] };
export function referenceSolveFor(taskId: string): ((ws: string) => Promise<void>) | undefined;

import type { LongComputerUseCase } from "./tasks.mjs";

export const AUTHORITY_SUITE_NAME: string;
export function loadManifestFile(path: string): { name?: string; version?: string; taskIds?: string[]; tasks?: LongComputerUseCase[] };
export function selectLongCases(options?: {
  suite?: string;
  manifestPath?: string;
  manifest?: { name?: string; version?: string; taskIds?: string[]; tasks?: LongComputerUseCase[] };
  onlyIds?: Set<string> | string[];
}): { cases: LongComputerUseCase[]; datasetName: string; datasetVersion: string };

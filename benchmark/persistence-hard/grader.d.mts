export const GRADER_VERSION: string;

export interface ScenarioLike {
  id: string;
  mustInclude?: string[];
  mustIncludeAny?: string[][];
  mustExclude?: string[];
  scopedExclusions?: string[];
  mustAppearInOrder?: string[];
  mustMatch?: string[];
  mustNotMatch?: string[];
  mustMatchAny?: string[][];
}

export interface ScoreResult {
  scenario: string;
  passed: boolean;
  missing: string[];
  anyMissing: string[];
  forbidden: string[];
  outOfOrder: boolean;
  patternMisses: string[];
  patternHits: string[];
}

export function calibratedForbiddenHits(answer: string, words: string[] | undefined): string[];
export function scoreAnswer(scenario: ScenarioLike, answer: string): ScoreResult;

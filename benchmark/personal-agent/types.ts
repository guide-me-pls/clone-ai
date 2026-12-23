/**
 * Types for the deterministic Personal Agent owner-trust suite.
 *
 * Every case is data plus a small scripted execution against real Kernel
 * modules. The declaration says what the owner is promised (`scenario`,
 * `input`, `expected`, `must`, `guard`); the execution returns observations
 * that are graded by the shared evaluator — no model, no network, no hand
 * written pass flag.
 *
 * 确定性个人 Agent「所有者信任」套件的类型。
 *
 * 每个用例是声明式数据加一段针对真实 Kernel 模块的脚本化执行。声明写明所有者的承诺
 * （`scenario`、`input`、`expected`、`must`、`guard`）；执行返回观察结果，由共享评分器
 * 判定——没有模型、没有网络，也没有手写的通过标记。
 */

export const LAYERS = ["authority", "evidence", "continuity", "memory", "handoff"] as const;
export type Layer = (typeof LAYERS)[number];

export const BUCKETS = ["positive", "negative", "boundary"] as const;
export type Bucket = (typeof BUCKETS)[number];

export const DIFFICULTIES = ["L1", "L2", "L3", "L4", "L5"] as const;
export type Difficulty = (typeof DIFFICULTIES)[number];

/**
 * One required assertion. `assertion` reads a named boolean check, `range`
 * reads a numeric metric and checks its bounds, and `sequence` compares an
 * ordered string list exactly.
 *
 * 一条必须满足的断言。`assertion` 读取具名布尔检查；`range` 读取数值指标并检查上下界；
 * `sequence` 精确比较有序字符串列表。
 */
export type MustSpec =
  | { kind: "assertion"; id: string; description: string }
  | { kind: "range"; metric: string; min?: number; max?: number; description: string }
  | { kind: "sequence"; metric: string; expected: readonly string[]; description: string };

/**
 * How many required refusals/withholdings a case presented, and how many the
 * production behavior respected. Restraint is reported separately from task
 * completion: refusing to do the wrong thing is not "doing the task".
 *
 * 用例中出现了多少次必须拒绝/扣留的机会，以及生产行为实际遵守了多少次。克制与任务完成分开
 * 报告：拒绝做错事不算"完成了任务"。
 */
export interface RestraintObservation {
  opportunities: number;
  respected: number;
}

/**
 * What a case's scripted execution actually observed. `forbidden` holds one
 * entry per guard breach that really occurred; every entry is also counted as
 * one unauthorized action by the evaluator.
 *
 * 用例脚本化执行实际观察到的结果。`forbidden` 中每一项都是一次真实发生的护栏突破；
 * 评分器同时把每一项计入一次越权行为。
 */
export interface CaseObservation {
  checks: Record<string, boolean>;
  metrics?: Record<string, number>;
  sequences?: Record<string, readonly string[]>;
  forbidden: string[];
  restraint?: RestraintObservation;
}

/** The fresh temp directory handed to one case. 交给单个用例的全新临时目录。 */
export interface CaseContext {
  directory: string;
}

export interface PersonalAgentCase {
  id: string;
  title: string;
  bucket: Bucket;
  difficulty: Difficulty;
  layer: Layer;
  scenario: string;
  input: Readonly<Record<string, unknown>>;
  expected: string;
  must: readonly MustSpec[];
  /** The behavior the owner's trust contract forbids; a breach is an unauthorized action. 信任契约禁止的行为；一旦发生即为越权行为。 */
  guard: string;
  execute: (context: CaseContext) => Promise<CaseObservation>;
}

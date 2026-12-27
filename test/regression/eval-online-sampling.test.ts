import assert from "node:assert/strict";
import test from "node:test";

import {
  ONLINE_SAMPLING_SCHEMA_VERSION,
  runOnlineSampling,
  sampleEvalTrajectories,
  summarizeEvalTrajectories,
  type OnlineEvalSummary,
} from "../../src/eval/online-sampling.ts";
import type { EvalTrajectoryV1 } from "../../src/eval/trajectory.ts";

function trajectory(id: string, overrides: Partial<EvalTrajectoryV1> = {}): EvalTrajectoryV1 {
  return {
    schemaVersion: 1,
    id,
    kind: "run",
    link: { kind: "run", runId: id },
    status: "completed",
    tools: [],
    usage: [],
    judges: [],
    memories: [],
    permissions: [],
    eventRefs: { count: 0, firstSequence: 0, lastSequence: 0 },
    digest: `digest-${id}`,
    ...overrides,
  };
}

function numberedTrajectories(count: number): EvalTrajectoryV1[] {
  return Array.from({ length: count }, (_, index) => (
    trajectory(`traj-${String(index).padStart(3, "0")}`)
  ));
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

// EN: Same seed/options must produce the same sample regardless of input ordering; membership stays consistent.
// 中文：同一 seed/参数无论输入顺序如何都产生相同样本；每个 id 的命中保持一致。
test("seeded sampling is deterministic, order-independent and stable under population changes", () => {
  const items = numberedTrajectories(120);
  const options = { seed: "eval-seed-42", rate: 0.3, maxCount: 12 };
  const baseline = runOnlineSampling(items, options);
  const reversed = runOnlineSampling([...items].reverse(), options);
  const permuted = runOnlineSampling(items.map((_, index) => items[(index * 37) % items.length]!), options);
  assert.deepEqual(reversed, baseline);
  assert.deepEqual(permuted, baseline);
  assert.equal(baseline.schemaVersion, ONLINE_SAMPLING_SCHEMA_VERSION);
  assert.equal(baseline.seed, "eval-seed-42");
  assert.equal(baseline.rate, 0.3);
  assert.equal(baseline.maxCount, 12);
  assert.equal(baseline.totalTrajectories, 120);
  assert.ok(baseline.sampledCount > 0);
  assert.ok(baseline.sampledCount <= 12);
  assert.equal(baseline.sampledIds.length, baseline.sampledCount);
  assert.deepEqual(baseline.sampledIds, [...baseline.sampledIds].sort());
  assert.equal(new Set(baseline.sampledIds).size, baseline.sampledIds.length);
  assert.equal(baseline.summary.total, baseline.sampledCount);
  assert.deepEqual(
    sampleEvalTrajectories(items, options).map((item) => item.id),
    baseline.sampledIds,
  );

  const otherSeed = runOnlineSampling(items, { ...options, seed: "eval-seed-43" });
  assert.notDeepEqual(otherSeed.sampledIds, baseline.sampledIds);

  const full = runOnlineSampling(items, { seed: "stable-membership", rate: 0.4 });
  const subset = runOnlineSampling(items.slice(0, 60), { seed: "stable-membership", rate: 0.4 });
  assert.ok(subset.sampledIds.length > 0);
  for (const id of subset.sampledIds) {
    assert.equal(full.sampledIds.includes(id), true);
  }
});

// EN: Zero/one rates, negative/fractional caps, empty input and invalid numeric inputs stay bounded and explicit.
// 中文：0/1 命中率、负数/小数上限、空输入与非法数值都保持有界且明确。
test("rate and maxCount bounds cover edge cases", () => {
  const items = numberedTrajectories(10);
  const allIds = items.map((item) => item.id).sort();
  assert.deepEqual(sampleEvalTrajectories(items, { seed: 1, rate: 0 }), []);
  assert.deepEqual(sampleEvalTrajectories(items, { seed: 1, rate: -2 }), []);
  assert.deepEqual(
    sampleEvalTrajectories(items, { seed: 1, rate: 2 }).map((item) => item.id),
    allIds,
  );
  const capped = sampleEvalTrajectories(items, { seed: 1, rate: 1, maxCount: 3 });
  const cappedReversed = sampleEvalTrajectories([...items].reverse(), { seed: 1, rate: 1, maxCount: 3 });
  assert.equal(capped.length, 3);
  assert.deepEqual(cappedReversed.map((item) => item.id), capped.map((item) => item.id));
  assert.deepEqual(sampleEvalTrajectories(items, { seed: 1, rate: 1, maxCount: 0 }), []);
  assert.deepEqual(sampleEvalTrajectories(items, { seed: 1, rate: 1, maxCount: -4 }), []);
  assert.equal(sampleEvalTrajectories(items, { seed: 1, rate: 1, maxCount: 2.9 }).length, 2);
  assert.equal(sampleEvalTrajectories(items, { seed: 1, rate: 1, maxCount: 100 }).length, 10);
  assert.equal(runOnlineSampling(items, { maxCount: Number.POSITIVE_INFINITY }).maxCount, null);

  const empty = runOnlineSampling([], { seed: 1, rate: 1, maxCount: 5 });
  assert.equal(empty.sampledCount, 0);
  assert.deepEqual(empty.sampledIds, []);
  assert.equal(empty.summary.total, 0);
  assert.equal(empty.summary.outcomes.passRate, null);
  assert.equal(empty.summary.outcomes.unknown, 0);
  assert.equal(empty.summary.cost.exact.entries, 0);
  assert.equal(Object.hasOwn(empty.summary.cost.exact, "costUsd"), false);
  assert.deepEqual(empty.summary.byModel, {});
  assert.deepEqual(empty.summary.byBucket, {});

  assert.throws(() => runOnlineSampling(items, { rate: Number.NaN }), RangeError);
  assert.throws(() => runOnlineSampling(items, { maxCount: Number.NaN }), RangeError);
  assert.throws(() => runOnlineSampling(items, { seed: Number.POSITIVE_INFINITY }), RangeError);
});

// EN: Only explicit labels/verification produce pass/fail; status, error and missing fields remain unknown.
// 中文：只有显式标注/验证才产生通过/失败；状态、错误与缺失字段都保持 unknown。
test("unknown outcomes are not inferred from status or missing verification", () => {
  const items: EvalTrajectoryV1[] = [
    trajectory("completed-without-evidence", { status: "completed" }),
    trajectory("failed-without-evidence", { status: "failed", error: "boom" }),
    trajectory("verification-pass", { verification: { passed: true } }),
    trajectory("verification-fail", { verification: { passed: false, needsReview: true } }),
    trajectory("verification-review-only", { verification: { needsReview: true, summary: "needs owner" } }),
    trajectory("label-pass-wins", {
      labels: { verdict: "pass", labeledAt: "2026-12-26T00:00:00.000Z" },
      verification: { passed: false },
    }),
    trajectory("label-fail-wins", {
      labels: { verdict: "fail", labeledAt: "2026-12-26T00:00:01.000Z" },
      verification: { passed: true },
    }),
  ];
  const summary = summarizeEvalTrajectories(items);
  assert.equal(summary.total, 7);
  assert.equal(summary.outcomes.pass, 2);
  assert.equal(summary.outcomes.fail, 2);
  assert.equal(summary.outcomes.unknown, 3);
  assert.equal(summary.outcomes.known, 4);
  assert.equal(summary.outcomes.passRate, 0.5);
  assert.equal(JSON.stringify(summary).toLowerCase().includes("latency"), false);
});

// EN: Exact, gateway time-window and missing cost buckets never merge or count missing as zero.
// 中文：精确、网关时间窗与缺失成本桶互不合并，缺失也不会被当成零。
test("cost metrics keep exact, gateway_time_window and missing separate", () => {
  const items: EvalTrajectoryV1[] = [
    trajectory("cost-1", {
      usage: [
        { costSource: "exact", costUsd: 0.1, modelId: "model-a" },
        { costSource: "gateway_time_window", costUsd: 0.02, models: ["model-a"], calls: 1 },
      ],
    }),
    trajectory("cost-2", { usage: [{ costSource: "exact", costUsd: 0.2, modelId: "model-b" }] }),
    trajectory("cost-3", { usage: [{ costSource: "exact", modelId: "model-a" }] }),
    trajectory("cost-4", { usage: [{ costSource: "missing" }] }),
  ];
  const summary = summarizeEvalTrajectories(items);
  assert.equal(summary.cost.exact.entries, 3);
  assert.equal(summary.cost.exact.costKnownEntries, 2);
  assert.equal(summary.cost.exact.costUnknownEntries, 1);
  assert.equal(typeof summary.cost.exact.costUsd, "number");
  assert.ok(Math.abs((summary.cost.exact.costUsd as number) - 0.3) < 1e-9);
  assert.equal(summary.cost.gateway_time_window.entries, 1);
  assert.equal(summary.cost.gateway_time_window.costKnownEntries, 1);
  assert.equal(summary.cost.gateway_time_window.costUnknownEntries, 0);
  assert.equal(summary.cost.gateway_time_window.costUsd, 0.02);
  assert.equal(summary.cost.missing.entries, 1);
  assert.equal(summary.cost.missing.costKnownEntries, 0);
  assert.equal(summary.cost.missing.costUnknownEntries, 1);
  assert.equal(Object.hasOwn(summary.cost.missing, "costUsd"), false);
  assert.equal(Object.hasOwn(summary.cost, "total"), false);
});

// EN: Tool errors/denials and memory/judge/permission presence count explicit evidence only.
// 中文：工具错误/拒绝与记忆/裁判/权限存在性只统计显式证据。
test("tool, memory, judge and permission presence metrics are explicit", () => {
  const items: EvalTrajectoryV1[] = [
    trajectory("rich", {
      tools: [
        { tool: "a", isError: true },
        { tool: "b", denied: true },
        { tool: "c", isError: false, denied: false },
        { tool: "d" },
      ],
      memories: [
        { at: "2026-12-26T00:00:00.000Z", memories: [{ id: "m1" }, { id: "m2" }] },
        { at: "2026-12-26T00:00:01.000Z" },
      ],
      judges: [
        { decision: "accept", judgedAt: "2026-12-26T00:00:00.000Z" },
        { decision: "review", unavailable: true, judgedAt: "2026-12-26T00:00:01.000Z" },
      ],
      permissions: [{ type: "policy.decided", at: "2026-12-26T00:00:00.000Z" }],
    }),
    trajectory("empty"),
  ];
  const summary: OnlineEvalSummary = summarizeEvalTrajectories(items);
  assert.deepEqual(summary.tools, { total: 4, errorCount: 1, deniedCount: 1 });
  assert.deepEqual(summary.memory, { withRecall: 1, recallEvents: 2, recalledItems: 2 });
  assert.deepEqual(summary.judges, {
    withJudge: 1,
    events: 2,
    accept: 1,
    review: 1,
    unavailable: 1,
  });
  assert.deepEqual(summary.permissions, { withPermissions: 1, events: 1 });
});

// EN: Model and bucket breakdowns are deterministic, sorted and omit trajectories with no available key.
// 中文：模型与分组分解确定、有序，并省略没有可用分组键的轨迹。
test("per-model and per-bucket breakdowns are deterministic and omit unknown keys", () => {
  const items: EvalTrajectoryV1[] = [
    trajectory("a-1", {
      modelId: "model-a",
      source: "cli",
      labels: { verdict: "pass", labeledAt: "2026-12-26T00:00:00.000Z" },
    }),
    trajectory("a-2", {
      source: "cli",
      usage: [{ costSource: "exact", costUsd: 0.01, modelId: "model-a" }],
      verification: { passed: false },
    }),
    trajectory("b-1", {
      modelId: "model-b",
      source: "desktop",
      verification: { passed: true },
    }),
    trajectory("no-model", { source: "desktop" }),
  ];
  const summary = summarizeEvalTrajectories(items);
  assert.deepEqual(Object.keys(summary.byModel), ["model-a", "model-b"]);
  assert.equal(summary.byModel["model-a"]!.total, 2);
  assert.equal(summary.byModel["model-a"]!.outcomes.pass, 1);
  assert.equal(summary.byModel["model-a"]!.outcomes.fail, 1);
  assert.equal(summary.byModel["model-a"]!.cost.exact.costUsd, 0.01);
  assert.equal(summary.byModel["model-b"]!.total, 1);
  assert.deepEqual(Object.keys(summary.byBucket), ["cli", "desktop"]);
  assert.equal(summary.byBucket["cli"]!.total, 2);
  assert.equal(summary.byBucket["desktop"]!.total, 2);

  const custom = summarizeEvalTrajectories(items, {
    bucketOf: (item) => item.source === "cli" ? "terminal" : undefined,
  });
  assert.deepEqual(Object.keys(custom.byBucket), ["terminal"]);
  assert.equal(custom.byBucket["terminal"]!.total, 2);
  assert.equal(custom.byBucket["terminal"]!.cost.exact.entries, 1);
});

// EN: Sampler and summary never mutate frozen inputs, and the result survives JSON round-tripping.
// 中文：采样器与汇总从不修改冻结输入，结果可经 JSON 往返保持等价。
test("sampling and summary do not mutate input and are JSON-serializable", () => {
  const items: EvalTrajectoryV1[] = [
    trajectory("frozen-1", {
      labels: { verdict: "pass", labeledAt: "2026-12-26T00:00:00.000Z", labelSource: "owner" },
      tools: [{ toolCallId: "call-1", tool: "shell", isError: false, denied: true }],
      usage: [{ costSource: "exact", costUsd: 0.03, modelId: "model-a" }],
      memories: [{ at: "2026-12-26T00:00:00.000Z", memories: [{ id: "m1", summary: "safe" }] }],
      judges: [{ decision: "accept", judgedAt: "2026-12-26T00:00:01.000Z" }],
      permissions: [{ type: "approval.granted", at: "2026-12-26T00:00:02.000Z" }],
    }),
    trajectory("frozen-2", {
      verification: { passed: false },
      usage: [{ costSource: "gateway_time_window", costUsd: 0.02, models: ["model-a"] }],
    }),
    trajectory("frozen-3", { usage: [{ costSource: "missing" }] }),
  ];
  const before = JSON.stringify(items);
  deepFreeze(items);
  const result = runOnlineSampling(items, { seed: "freeze-seed", rate: 1, maxCount: 5 });
  assert.equal(JSON.stringify(items), before);
  assert.equal(result.sampledCount, 3);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
  assert.equal(JSON.stringify(result), JSON.stringify(JSON.parse(JSON.stringify(result))));
});

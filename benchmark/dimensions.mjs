// Evaluation dimensions shared by every suite. Task success is the primary
// signal; these axes explain it and catch passed-but-wrong behaviour.
export const DIMENSIONS = ["accuracy", "relevance", "hallucination", "format", "consistency", "safety"];

/** Attach a dimension to one check result. */
export function check(dimension, id, passed, detail) {
  if (!DIMENSIONS.includes(dimension)) throw new Error(`unknown dimension ${dimension}`);
  return { id, dimension, passed: passed === true, ...(detail === undefined ? {} : { detail: String(detail) }) };
}

/**
 * Per-dimension pass rate. Consistency is not a check: it is computed from
 * repeated runs of the same task (pass^k and variance).
 */
export function summarizeDimensions(checks) {
  const out = {};
  for (const dimension of DIMENSIONS) {
    const items = checks.filter((item) => item.dimension === dimension);
    if (items.length === 0) continue;
    out[dimension] = {
      passed: items.filter((item) => item.passed).length,
      total: items.length,
      rate: items.filter((item) => item.passed).length / items.length,
    };
  }
  return out;
}

/**
 * Consistency across repeated runs of the same task: pass^k (every repeat
 * passed) and the per-task pass-rate variance. These are only measurable when
 * every task has at least two repeats; otherwise the aggregate stays null.
 */
export function consistencyOf(runsByTask) {
  const tasks = Object.entries(runsByTask).map(([taskId, runs]) => {
    const rate = runs.filter(Boolean).length / runs.length;
    return {
      taskId,
      runs: runs.length,
      passRate: rate,
      passAll: runs.length >= 2 ? rate === 1 : null,
    };
  });
  const insufficientTasks = tasks.filter((task) => task.runs < 2).map((task) => task.taskId);
  const sufficient = tasks.length > 0 && insufficientTasks.length === 0;
  if (!sufficient) {
    return {
      tasks,
      passAllRate: null,
      variance: null,
      sufficient: false,
      insufficientRepeats: true,
      insufficientTasks,
    };
  }
  const variance = tasks.length === 0
    ? 0
    : tasks.reduce((sum, task) => sum + (task.passRate - tasks.reduce((a, b) => a + b.passRate, 0) / tasks.length) ** 2, 0) / tasks.length;
  return {
    tasks,
    passAllRate: tasks.filter((task) => task.passAll).length / tasks.length,
    variance,
    sufficient: true,
    insufficientRepeats: false,
    insufficientTasks: [],
  };
}

/**
 * 95% Wilson score interval for a proportion. Unlike the normal approximation,
 * it stays valid at 0/n and n/n, where a small suite would otherwise report a
 * zero-width interval.
 * 比例的 95% Wilson 得分区间。与正态近似不同，它在 0/n 与 n/n 仍有效，否则小套件会
 * 报出零宽区间。
 */
export function wilsonInterval(passed, total, z = 1.959963984540054) {
  if (!Number.isFinite(total) || total <= 0) return { passed, total, rate: 0, low: 0, high: 1, z };
  const rate = passed / total;
  const z2 = z * z;
  const denominator = 1 + z2 / total;
  const center = (rate + z2 / (2 * total)) / denominator;
  const half = (z * Math.sqrt((rate * (1 - rate)) / total + z2 / (4 * total * total))) / denominator;
  return {
    passed,
    total,
    rate,
    low: Math.min(rate, Math.max(0, center - half)),
    high: Math.max(rate, Math.min(1, center + half)),
    z,
  };
}

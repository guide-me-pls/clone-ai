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
 * passed) and the per-task pass-rate variance.
 */
export function consistencyOf(runsByTask) {
  const tasks = Object.entries(runsByTask).map(([taskId, runs]) => {
    const rate = runs.filter(Boolean).length / runs.length;
    return { taskId, runs: runs.length, passRate: rate, passAll: rate === 1 };
  });
  const variance = tasks.length === 0
    ? 0
    : tasks.reduce((sum, task) => sum + (task.passRate - tasks.reduce((a, b) => a + b.passRate, 0) / tasks.length) ** 2, 0) / tasks.length;
  return { tasks, passAllRate: tasks.length === 0 ? 0 : tasks.filter((task) => task.passAll).length / tasks.length, variance };
}

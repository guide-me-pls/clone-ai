import { runPyChecks } from "./lib.mjs";

export async function run({ worktree, checks }) {
  return runPyChecks(worktree, "test_l2.py", checks, { timeoutMs: 120000 });
}

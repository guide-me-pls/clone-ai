import { runPyChecks } from "./lib.mjs";

export async function run({ worktree, checks }) {
  return runPyChecks(worktree, "test_q5.py", checks, { timeoutMs: 90000 });
}

import { runPyChecks } from "./lib.mjs";

export async function run({ worktree, checks }) {
  return runPyChecks(worktree, "test_r1.py", checks, { timeoutMs: 120000 });
}

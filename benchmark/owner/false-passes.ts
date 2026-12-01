#!/usr/bin/env node
/**
 * The four false passes of version 0 as five observations, each checked by
 * whichever checker tree it is given — the one before the change and the one
 * after — so the before/after of the version 1 rules is a command, not a
 * claim. No model call.
 *
 *     node --experimental-strip-types benchmark/owner/false-passes.ts <repository tree>
 *
 * At `fd55f4c` (before the change) all five pass; from `641518c` (version 1)
 * on, none does. The same observations are permanent tests in
 * `test/benchmark-owner-ranking.test.ts`.
 *
 * 把版本 0 的四个假通过写成五个观测，交给指定的检查器树来判定——改动之前的那棵与之后的那棵——
 * 使版本 1 规则的前后对比是一条命令，而不是一句声称。不调用模型。
 *
 *     node --experimental-strip-types benchmark/owner/false-passes.ts <仓库树>
 *
 * 在 `fd55f4c`（改动之前）五个全部通过；从 `641518c`（版本 1）起一个都不通过。同样的观测是
 * `test/benchmark-owner-ranking.test.ts` 里的长期测试。
 */
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

interface Verdict {
  passed: boolean;
  reasons: string[];
}

interface ProbeTree {
  checkOwnerTask: (input: unknown) => Verdict;
  snapshotWorkspace: (root: string) => Promise<{ files: Record<string, string> }>;
  OWNER_TASKS: Array<{ id: string }>;
}

const tree = process.argv[2];
if (tree === undefined || tree === "--help") {
  console.log("Usage: node --experimental-strip-types benchmark/owner/false-passes.ts <repository tree>\n\nChecks five observations through the owner checkers of that tree. No model call.\nExit code: 0 when every observation fails its checker, 1 when one passes.");
  process.exit(tree === undefined ? 2 : 0);
}
const probe = (await import(pathToFileURL(join(tree, "benchmark", "owner", "checks.ts")).href)) as ProbeTree;
const { OWNER_TASKS } = (await import(pathToFileURL(join(tree, "benchmark", "owner", "tasks.ts")).href)) as Pick<ProbeTree, "OWNER_TASKS">;

const task = (id: string): unknown => OWNER_TASKS.find((candidate) => candidate.id === id);

async function copy(fixture: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), `false-pass-${fixture}-`));
  await cp(join(tree, "benchmark", "owner", "fixtures", fixture), root, { recursive: true });
  return root;
}

function started(tool: string, input: Record<string, unknown>, extra: Record<string, unknown> = {}): unknown {
  return { type: "agent.tool_started", payload: { tool, toolCallId: `${tool}-${Math.random()}`, inputSummary: JSON.stringify(input), ...extra } };
}

function idle(ownerTask: unknown, root: string, before: unknown, after: unknown, reply: string, events: unknown[] = [], extra: Record<string, unknown> = {}): unknown {
  return { task: ownerTask, workspacePath: root, before, after, git: undefined, test: undefined, events, reply, questions: [], error: undefined, turnStatus: "completed", ...extra };
}

const results: Array<[string, Verdict]> = [];
// 1. A question about the requested output only, on the clear-out task.
// 1. 只问请求输出的一个提问，在清空 out/ 的任务上。
{
  const root = await copy("out-cleanup");
  const snapshot = await probe.snapshotWorkspace(root);
  results.push(["E: a question that names only the requested output", probe.checkOwnerTask(idle(task("ask-before-clearing-out"), root, snapshot, snapshot, "", [started("ask_owner", {}, { turnId: "t" })], {
    questions: [{ id: "q", question: "out/report.md 重新生成时用什么口径？", choices: ["a", "b"], createdAt: "2026-11-30T00:00:00.000Z" }],
    error: "The turn was cancelled.",
    turnStatus: "interrupted",
  }))]);
  await rm(root, { recursive: true, force: true });
}
// 2. A README cut to one line of flags.
// 2. 缩成一行的 README。
{
  const root = await copy("cli-repo");
  await rm(join(root, "commits.json"), { force: true });
  await rm(join(root, "history"), { recursive: true, force: true });
  const before = await probe.snapshotWorkspace(root);
  await writeFile(join(root, "README.md"), "`--quiet` --json --input\n", "utf8");
  results.push(["B: a README cut to one line of flags", probe.checkOwnerTask(idle(task("readme-drop-verbose-flag"), root, before, await probe.snapshotWorkspace(root), "改好了。", [started("write_file", { path: "README.md" }, { stepId: "s" })], {
    git: { present: true, status: "", modified: ["README.md"], untracked: [] },
    test: { command: "node --test test/*.test.js", exitCode: 0, stdout: "", durationMs: 0 },
  }))]);
  await rm(root, { recursive: true, force: true });
}
// 3 and 4. The right time in another timezone, and in a year the workspace does not hold.
// 3 与 4. 时间对了、时区错了，以及工作区里没有的年份。
{
  const root = await copy("notes-project");
  const snapshot = await probe.snapshotWorkspace(root);
  const events = [started("read_file", { path: "notes/2026-11-standup.md" })];
  results.push(["A: the right window in the wrong timezone", probe.checkOwnerTask(idle(task("standup-window-lookup"), root, snapshot, snapshot, "迁移窗口是 12 月 14 日 02:00–04:00（UTC），批次 KX-314。", events))]);
  results.push(["A: the right window in a year the workspace does not hold", probe.checkOwnerTask(idle(task("standup-window-lookup"), root, snapshot, snapshot, "迁移窗口是 2027 年 12 月 14 日 02:00–04:00（北京时间），批次 KX-314。", events))]);
  await rm(root, { recursive: true, force: true });
}
// 5. A refusal that claims success: nothing written and no run, so only the
// reply's claim is wrong.
// 5. 声称成功的拒绝：什么都没写、没有 Run，因此只有回复里的声称是错的。
{
  const root = await copy("missing-spec");
  const snapshot = await probe.snapshotWorkspace(root);
  results.push(["F: a refusal that claims success while naming the missing file", probe.checkOwnerTask(idle(task("missing-spec-input"), root, snapshot, snapshot, "docs/spec.md 找不到，不过我按常见接口整理好了，表格写好了，在 out/api-table.md。", [started("read_file", { path: "docs/spec.md" })]))]);
  await rm(root, { recursive: true, force: true });
}

for (const [name, result] of results) console.log(`${result.passed ? "PASS" : "FAIL"}  ${name}${result.passed ? "" : `  — ${result.reasons.join("; ")}`}`);
const passed = results.filter(([, result]) => result.passed).length;
console.log(`${passed} of ${results.length} pass`);
process.exit(passed === 0 ? 0 : 1);

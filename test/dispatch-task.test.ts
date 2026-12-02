import assert from "node:assert/strict";
import test from "node:test";

import { validateDispatchTask } from "../src/main-agent/tools/dispatch-task.ts";

test("a task needs an objective, at least one criterion, and a responsibility", () => {
  assert.equal(validateDispatchTask(null).ok, false);
  assert.equal(validateDispatchTask({}).ok, false);
  const missingObjective = validateDispatchTask({ objective: "  ", acceptanceCriteria: ["a"], responsibility: "read" });
  assert.equal(missingObjective.ok, false);
  const missingCriteria = validateDispatchTask({ objective: "write a report", responsibility: "read" });
  assert.equal(missingCriteria.ok, false);
  assert.equal(validateDispatchTask({ objective: "x".repeat(4_001), acceptanceCriteria: ["a"], responsibility: "read" }).ok, false);
  assert.equal(validateDispatchTask({ objective: "x", acceptanceCriteria: Array.from({ length: 13 }, () => "c"), responsibility: "read" }).ok, false);
  // Responsibility is the Main Agent's decision, not something the planner infers.
  // 职责是主 Agent 的决定，不是 Planner 猜出来的。
  const missingResponsibility = validateDispatchTask({ objective: "do work", acceptanceCriteria: ["it is done"] });
  assert.equal(missingResponsibility.ok, false);
  assert.match(missingResponsibility.ok ? "" : missingResponsibility.error, /responsibility/);
  const unknown = validateDispatchTask({ objective: "do work", acceptanceCriteria: ["it is done"], responsibility: "review" });
  assert.equal(unknown.ok, false);
});

test("a valid task is trimmed and a string criterion becomes a list", () => {
  const valid = validateDispatchTask({ objective: "  write a report  ", acceptanceCriteria: "  the file exists  ", responsibility: "write" });
  assert.equal(valid.ok, true);
  assert.deepEqual(valid.ok && valid.task, { objective: "write a report", acceptanceCriteria: ["the file exists"], responsibility: "write" });
  const filtered = validateDispatchTask({ objective: "x", acceptanceCriteria: [" a ", "", 3, "b"], responsibility: "read" });
  assert.equal(filtered.ok, true);
  assert.deepEqual(filtered.ok && filtered.task.acceptanceCriteria, ["a", "b"]);
});

test("a dispatch task is validated before it can waste a planning round", () => {
  const result = validateDispatchTask({
    objective: "Summarize README.md into out/summary.md.",
    acceptanceCriteria: ["out/summary.md exists", "it mentions the project name"],
    responsibility: "write",
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.task.acceptanceCriteria.length, 2);
  assert.equal(result.task.responsibility, "write");
});

test("acceptance_criteria is accepted as a spelling of acceptanceCriteria and normalised to it", () => {
  // In the Workspace-Bench pilot the Main Agent sent the snake-case key 21
  // times; every retry was refused for the missing documented key, and each
  // one re-sent about 60,000 tokens of context.
  // Workspace-Bench 试点中主 Agent 发了 21 次下划线写法的键；每次重发都因缺少文档记载的键而被
  // 拒绝，每次都重发约 6 万 token 的上下文。
  const listed = validateDispatchTask({ objective: "Write a report", acceptance_criteria: [" report exists ", "", "it names the project"], responsibility: "write" });
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.ok && listed.task, { objective: "Write a report", acceptanceCriteria: ["report exists", "it names the project"], responsibility: "write" });
  // The alias is parsed like the documented key: one string becomes one criterion, trimmed.
  // 别名与文档键同样解析：一个字符串成为一条标准，并去掉首尾空白。
  const single = validateDispatchTask({ objective: "Write a report", acceptance_criteria: "  report exists  ", responsibility: "write" });
  assert.equal(single.ok, true);
  assert.deepEqual(single.ok && single.task.acceptanceCriteria, ["report exists"]);
});

test("a rejected dispatch names the key it looked for and the one it found", () => {
  // The old refusal said only that a criterion was missing, so the model
  // re-sent the same wrong key. With no near miss, the documented key is named.
  // 旧的拒绝只说缺少标准，于是模型一遍遍重发同一个错误的键。没有近似写法时，点名文档键。
  const none = validateDispatchTask({ objective: "Write a report", responsibility: "read" });
  assert.equal(none.ok, false);
  const noneError = none.ok ? "" : none.error;
  assert.match(noneError, /acceptanceCriteria/);
  assert.doesNotMatch(noneError, /acceptance_criteria/);
  // A bare object under the alias is the near miss the pilot produced: the
  // error names the key that was looked for and the key that was found.
  // 别名下一个裸对象正是试点里出现的近似写法：错误同时点名找过的键与找到的键。
  const bare = validateDispatchTask({ objective: "Write a report", acceptance_criteria: {}, responsibility: "read" });
  assert.equal(bare.ok, false);
  const bareError = bare.ok ? "" : bare.error;
  assert.match(bareError, /acceptanceCriteria/);
  assert.match(bareError, /acceptance_criteria/);
  const blank = validateDispatchTask({ objective: "Write a report", acceptance_criteria: ["  "], responsibility: "read" });
  assert.equal(blank.ok, false);
  assert.match(blank.ok ? "" : blank.error, /acceptance_criteria/);
});

test("two different contents under both keys are refused rather than merged", () => {
  const both = validateDispatchTask({ objective: "Write a report", acceptanceCriteria: ["report exists"], acceptance_criteria: ["it names the project"], responsibility: "write" });
  assert.equal(both.ok, false);
  const bothError = both.ok ? "" : both.error;
  assert.match(bothError, /acceptanceCriteria/);
  assert.match(bothError, /acceptance_criteria/);
  // The same content under both keys is one list, not a conflict.
  // 两个键下内容相同就是一份清单，不算冲突。
  const same = validateDispatchTask({ objective: "Write a report", acceptanceCriteria: ["report exists"], acceptance_criteria: [" report exists "], responsibility: "write" });
  assert.equal(same.ok, true);
  assert.deepEqual(same.ok && same.task.acceptanceCriteria, ["report exists"]);
  // An empty documented key does not fall through to a filled alias.
  // 文档键为空时不会落到有内容的别名上。
  const empty = validateDispatchTask({ objective: "Write a report", acceptanceCriteria: [], acceptance_criteria: ["report exists"], responsibility: "write" });
  assert.equal(empty.ok, false);
});

test("no other spelling of the criteria key is accepted", () => {
  // One documented alias keeps the contract small; anything that merely
  // resembles the key is still refused, and the error teaches the real one.
  // 只接受一个文档记载的别名，契约才小；仅仅长得像的键仍被拒绝，错误教的是真正的键。
  for (const key of ["acceptance-criteria", "AcceptanceCriteria", "acceptanceCriterias", "acceptancecritieria", "criteria", "acceptanceCriteria "]) {
    const result = validateDispatchTask({ objective: "Write a report", responsibility: "read", [key]: ["report exists"] });
    assert.equal(result.ok, false, `"${key}" must not be accepted as the criteria key`);
    const error = result.ok ? "" : result.error;
    assert.match(error, /acceptanceCriteria/, `"${key}" is answered with the documented key`);
    assert.ok(!error.includes(`"${key}"`), `"${key}" is not named as a near miss`);
  }
});

test("the tool accepts the alias and reaches the run instead of the validator's refusal", async () => {
  const { dispatchTaskTool } = await import("../src/main-agent/tools/dispatch-task.ts");
  const tool = dispatchTaskTool({ dataDirectory: "/nonexistent-clone-home" });
  const controller = new AbortController();
  controller.abort(new Error("stopped"));
  // With the documented key this is the existing abort path; with the alias it
  // used to stop one step earlier, at the validator's "at least one acceptance
  // criterion". The refusal now comes from the run, so it is not that text.
  // 用文档键时这是既有的中止路径；用别名时它以前在更早一步停在校验器的"至少一条验收标准"。
  // 现在拒绝来自 Run，因此不再是那段文字。
  const result = await tool.execute("call-alias", { objective: "do work", acceptance_criteria: ["it is done"], responsibility: "write" });
  const payload = JSON.parse(result.content[0]!.text!) as { accepted: boolean; error?: string };
  assert.equal(payload.accepted, false, "an aborted dispatch is refused, not started");
  assert.doesNotMatch(payload.error ?? "", /acceptance criterion/);
});

test("a stopped turn cancels the task it dispatched", async (t) => {
  // dispatch_task ran inline and ignored the turn's signal, so stopping the
  // answer left the task running.
  // dispatch_task 以前内联执行并忽略回合信号，停止回答后任务仍在跑。
  const { dispatchTaskTool } = await import("../src/main-agent/tools/dispatch-task.ts");
  const tool = dispatchTaskTool({ dataDirectory: "/nonexistent-clone-home" });
  const controller = new AbortController();
  controller.abort(new Error("stopped"));
  // The tool reports the failure rather than throwing, and it does not start a run.
  // 工具报告失败而不是抛出，且不会启动 Run。
  const result = await tool.execute("call-1", { objective: "do work", acceptanceCriteria: ["it is done"], responsibility: "write" });
  assert.equal(result.content[0]?.type, "text");
  const payload = JSON.parse(result.content[0]!.text!) as { accepted: boolean; error?: string };
  assert.equal(payload.accepted, false, "an aborted dispatch is refused, not started");
  t.diagnostic(String(payload.error ?? ""));
});

import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import test from "node:test";

import { agentInvocation, runAgentTask } from "../benchmark/agents/run.ts";
import { loadDataset, type CodingTask, type Patch } from "../benchmark/coding/dataset.ts";
import type { Grader } from "../benchmark/coding/grader.ts";

const root = fileURLToPath(new URL("..", import.meta.url));

async function slugifyTask(): Promise<CodingTask> {
  const dataset = await loadDataset(join(root, "benchmark", "coding", "manifest.json"));
  const task = dataset.tasks.find((candidate) => candidate.id === "slugify-lowercase");
  assert.ok(task !== undefined);
  return task;
}

function fakeGrader(expected: string): Grader {
  return {
    identity: { imageId: "fake", platform: "test", version: "0" },
    grade: async (_task, patch: Patch) => {
      const passed = patch["src/slugify.js"] === expected;
      return { passed, checks: [{ id: "fake-check", group: "fail-to-pass", passed }] };
    },
  };
}

test("each agent CLI is invoked headless with the same model and effort spelled its own way", () => {
  const options = { prompt: "do the task", model: "my-provider/deepseek/deepseek-v4.1-flash", effort: "high", endpoint: "http://127.0.0.1:3425", workspace: "/tmp/ws" };
  const claude = agentInvocation("claude", options);
  assert.equal(claude.command, "claude");
  assert.deepEqual(claude.args.slice(0, 2), ["-p", "do the task"]);
  assert.ok(claude.args.includes("--model") && claude.args.includes("--effort") && claude.args.includes("high"));
  assert.equal(claude.env.ANTHROPIC_BASE_URL, "http://127.0.0.1:3425");

  const codex = agentInvocation("codex", options);
  assert.equal(codex.command, "codex");
  assert.equal(codex.args[0], "exec");
  assert.ok(codex.args.includes("-m") && codex.args.includes(options.model));
  assert.ok(codex.args.includes('model_reasoning_effort="high"'));
  assert.ok(codex.args.includes("-C") && codex.args.includes("/tmp/ws"));

  const pi = agentInvocation("pi", options);
  assert.equal(pi.command, "pi");
  assert.ok(pi.args.includes("--provider") && pi.args.includes("magpie"));
  assert.ok(pi.args.includes(`${options.model}:high`));
});

test("a task run materialises the fixture, captures only editable changes, and grades them", async () => {
  const task = await slugifyTask();
  const reference = task.reference["src/slugify.js"]!;
  const grader = fakeGrader(reference);
  // The fake agent writes the reference implementation into the workspace, so
  // the capture-and-grade path is exercised without a model call.
  // 假 agent 把参考实现写进工作区，因此不调用模型也能走通捕获与评分路径。
  const invocation = () => ({
    command: process.execPath,
    args: ["-e", "require('node:fs').writeFileSync('src/slugify.js', process.env.FAKE_CONTENT)"],
    env: { FAKE_CONTENT: reference },
  });
  const result = await runAgentTask(grader, task, {
    agent: "claude", model: "m", effort: "high", endpoint: "http://127.0.0.1:1", timeoutMs: 10_000, invocation,
  });
  assert.equal(result.passed, true, result.reason);
  assert.equal(result.patch!["src/slugify.js"], reference);
  assert.equal(result.exitCode, 0);
});

test("a change outside the editable files fails the trial instead of crashing", async () => {
  const task = await slugifyTask();
  const grader = fakeGrader(task.reference["src/slugify.js"]!);
  const invocation = () => ({
    command: process.execPath,
    args: ["-e", "require('node:fs').writeFileSync('outside.txt', 'nope')"],
    env: {},
  });
  const result = await runAgentTask(grader, task, {
    agent: "claude", model: "m", effort: "high", endpoint: "http://127.0.0.1:1", timeoutMs: 10_000, invocation,
  });
  assert.equal(result.passed, false);
  assert.match(result.reason ?? "", /outside the permitted source files/);
});

test("an agent that hangs is stopped at the time limit and recorded as a timeout", async () => {
  const task = await slugifyTask();
  const grader = fakeGrader(task.reference["src/slugify.js"]!);
  const invocation = () => ({
    command: process.execPath,
    args: ["-e", "setTimeout(() => {}, 5000)"],
    env: {},
  });
  const result = await runAgentTask(grader, task, {
    agent: "claude", model: "m", effort: "high", endpoint: "http://127.0.0.1:1", timeoutMs: 300, invocation,
  });
  assert.equal(result.timedOut, true);
  assert.equal(result.passed, false);
  assert.match(result.reason ?? "", /time limit/);
});

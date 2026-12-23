import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";

import type { AgentModelRequest, AgentModelResponse } from "../../src/agent/loop.ts";
import type { ExecutionAssignment, ExecutionEvent } from "../../src/core/contracts.ts";
import { NativeAgentWorker, type NativeModelClient } from "../../src/workers/native-agent-worker.ts";

// Editing a markdown file is not a code change, so the worker must not run the
// workspace's tests automatically after it. The wrapper around `write_file` and
// `edit_file` used to call `run_tests` with `input: {}` after every successful
// write, so editing `docs/guide.md` ran an unscoped pytest over unrelated tests.
// 编辑 Markdown 不是代码变更，因此 Worker 不得在写入后自动运行工作区测试。包在
// `write_file` / `edit_file` 外的包装过去在每次成功写入后都以 `input: {}` 调用
// `run_tests`，所以编辑 `docs/guide.md` 会触发全仓的不相关 pytest。

async function workspace(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "clone-md-scope-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  return directory;
}

function scriptedClient(responses: AgentModelResponse[], requests: AgentModelRequest[]): NativeModelClient {
  let index = 0;
  return {
    async complete(request) {
      requests.push(request);
      const next = responses[Math.min(index, responses.length - 1)];
      index += 1;
      return next ?? { content: "Done", toolCalls: [] };
    },
  };
}

function assignment(path: string): ExecutionAssignment {
  return {
    run: { id: "run-md-scope", taskId: "task-md-scope", status: "running", createdAt: "", updatedAt: "" },
    task: { id: "task-md-scope", triggerId: "t", title: "edit guide", objective: "Edit docs/guide.md", acceptanceCriteria: [], createdAt: "" },
    step: {
      id: "s1",
      title: "Edit markdown",
      instructions: "Edit docs/guide.md and replace its content with New content.",
      risk: "reversible_write",
      acceptanceCriteria: ["docs/guide.md contains New content"],
      scopes: [],
    },
    executor: { agentId: "native", providerId: "native" },
    workspacePath: path,
    unrestrictedDomains: ["files"],
  };
}

test("editing docs/guide.md does not trigger an automatic unscoped run_tests", async (t) => {
  const directory = await workspace(t);
  const guide = join(directory, "docs", "guide.md");
  const requests: AgentModelRequest[] = [];
  let testsRuns = 0;

  const worker = new NativeAgentWorker({
    id: "native",
    label: "Native",
    createClient: () => scriptedClient([
      {
        content: null,
        toolCalls: [{ id: "edit-1", name: "edit_file", arguments: JSON.stringify({ path: guide, content: "New content" }) }],
      },
      { content: "Done", toolCalls: [] },
    ], requests),
    tools: [
      {
        name: "edit_file",
        description: "edit a file",
        risk: "write",
        pathOf: (input) => String(input.path),
        run: async (call) => {
          const target = String(call.input.path);
          await mkdir(dirname(target), { recursive: true });
          await writeFile(target, String(call.input.content ?? ""), "utf8");
          return { output: `Edited ${target}` };
        },
      },
      {
        name: "run_tests",
        description: "run the workspace tests",
        risk: "write",
        evidenceKind: "observation",
        run: async () => {
          testsRuns += 1;
          return { output: "python3 -m pytest\nexit 0" };
        },
      },
    ],
  });

  const events: ExecutionEvent[] = [];
  for await (const event of worker.execute(assignment(directory))) events.push(event);

  const toolResults = (requests.at(-1)?.messages ?? [])
    .filter((message) => message.role === "tool")
    .map((message) => String(message.content));
  const editResult = toolResults.find((content) => content.includes("Edited")) ?? "";

  assert.equal(testsRuns, 0, "run_tests must not be called automatically for a markdown edit");
  assert.doesNotMatch(editResult, /\[run_tests\]/, "the edit_file result must carry no automatic run_tests output");
});

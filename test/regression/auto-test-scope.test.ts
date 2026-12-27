import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";

import type { AgentModelRequest, AgentModelResponse } from "../../src/agent/loop.ts";
import type { ExecutionAssignment, ExecutionEvent } from "../../src/core/contracts.ts";
import { NativeAgentWorker, type NativeModelClient } from "../../src/workers/native-agent-worker.ts";

// The automatic post-write test run used to discover the whole workspace after
// every write. In the doc_translate attempt 6 replay that produced 205 failing
// automatic runs, and each failure re-prompted the Worker to run tests again.
// 写后自动测试过去在每次写入后都发现整个工作区。doc_translate 第 6 次回放因此产生了
// 205 次失败的自动运行，而且每次失败都会再次提醒 Worker 去跑测试。

async function workspace(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "clone-auto-scope-"));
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
    run: { id: "run-auto-scope", taskId: "task-auto-scope", status: "running", createdAt: "", updatedAt: "" },
    task: { id: "task-auto-scope", triggerId: "t", title: "edit", objective: "Edit a file", acceptanceCriteria: [], createdAt: "" },
    step: {
      id: "s1",
      title: "Edit",
      instructions: "Edit the file named in the request.",
      risk: "reversible_write",
      acceptanceCriteria: [],
      scopes: [],
    },
    executor: { agentId: "native", providerId: "native" },
    workspacePath: path,
    unrestrictedDomains: ["files"],
  };
}

function editTool(): {
  name: string;
  description: string;
  risk: "write";
  pathOf: (input: Record<string, unknown>) => string;
  run: (call: { name: string; input: Record<string, unknown> }) => Promise<{ output: string }>;
} {
  return {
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
  };
}

test("editing a test file scopes the automatic run_tests to that file", async (t) => {
  const directory = await workspace(t);
  const testFile = join(directory, "tests", "test_unit.py");
  const requests: AgentModelRequest[] = [];
  const inputs: Array<Record<string, unknown>> = [];

  const worker = new NativeAgentWorker({
    id: "native",
    label: "Native",
    createClient: () => scriptedClient([
      { content: null, toolCalls: [{ id: "edit-1", name: "edit_file", arguments: JSON.stringify({ path: testFile, content: "def test_ok():\n    assert True\n" }) }] },
      { content: "Done", toolCalls: [] },
    ], requests),
    tools: [
      editTool(),
      {
        name: "run_tests",
        description: "run the workspace tests",
        risk: "write",
        evidenceKind: "observation",
        pathOf: (input) => (Array.isArray(input.paths) && typeof input.paths[0] === "string" ? input.paths[0] : "."),
        run: async (call) => {
          inputs.push(call.input);
          return { output: "python3 -m pytest tests/test_unit.py\nexit 0" };
        },
      },
    ],
  });

  const events: ExecutionEvent[] = [];
  for await (const event of worker.execute(assignment(directory))) events.push(event);

  assert.deepEqual(inputs, [{ paths: [testFile] }], "the automatic run_tests must target the written test file");
  const toolResults = (requests.at(-1)?.messages ?? [])
    .filter((message) => message.role === "tool")
    .map((message) => String(message.content));
  assert.ok(toolResults.some((content) => content.includes("[run_tests]")), "the write result carries the automatic test output");
});

test("a failing automatic run_tests does not prompt the worker to run tests again", async (t) => {
  const directory = await workspace(t);
  const sourceFile = join(directory, "src", "app.py");
  const requests: AgentModelRequest[] = [];
  const inputs: Array<Record<string, unknown>> = [];

  const worker = new NativeAgentWorker({
    id: "native",
    label: "Native",
    createClient: () => scriptedClient([
      { content: null, toolCalls: [{ id: "edit-1", name: "edit_file", arguments: JSON.stringify({ path: sourceFile, content: "VALUE = 1\n" }) }] },
      { content: "Changed src/app.py; the workspace suite still fails on pre-existing collection errors.", toolCalls: [] },
    ], requests),
    tools: [
      editTool(),
      {
        name: "run_tests",
        description: "run the workspace tests",
        risk: "write",
        evidenceKind: "observation",
        pathOf: (input) => (Array.isArray(input.paths) && typeof input.paths[0] === "string" ? input.paths[0] : "."),
        run: async (call) => {
          inputs.push(call.input);
          return { output: "python3 -m pytest\nexit 1\nERROR tests/test_broken_collection.py", isError: true };
        },
      },
    ],
  });

  const events: ExecutionEvent[] = [];
  for await (const event of worker.execute(assignment(directory))) events.push(event);

  assert.deepEqual(inputs, [{}], "a source write keeps the unscoped automatic run");
  assert.equal(requests.length, 2, "the failing automatic run must not trigger another model round");
  const prompted = requests.flatMap((request) => request.messages).some((message) => String(message.content).includes("Run the workspace's tests with run_tests now"));
  assert.equal(prompted, false, "the Worker was already given the automatic test output");
  assert.equal(events.at(-1)?.type, "completed");
});

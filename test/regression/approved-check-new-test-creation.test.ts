import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { NativeAgentWorker, type NativeModelClient } from "../../src/workers/native-agent-worker.ts";
import type { AgentModelRequest, AgentModelResponse } from "../../src/agent/loop.ts";
import { fileTools } from "../../src/workers/native-worker-factory.ts";
import type { ExecutionAssignment, ExecutionEvent } from "../../src/core/contracts.ts";
import { FileHistory } from "../../src/core/file-history.ts";

// Under Approved check, the worker may create NEW test files and refine files it
// created in this Run, while pre-existing tests stay read-only.
// 在 `Approved check` 下，Worker 可以新建测试文件并迭代本 Run 自己创建的测试文件，
// 而既有测试文件保持不可改写。

function fakeClient(responses: AgentModelResponse[], requests: AgentModelRequest[] = []): NativeModelClient {
  let index = 0;
  return {
    async complete(request) {
      requests.push(request);
      return responses[Math.min(index++, responses.length - 1)]!;
    },
  };
}

test("Approved check allows creating and refining a new test file but still refuses an existing test", async (t: TestContext) => {
  const dataDirectory = realpathSync(await mkdtemp(join(tmpdir(), "clone-newtest-home-")));
  const directory = realpathSync(await mkdtemp(join(tmpdir(), "clone-newtest-ws-")));
  t.after(async () => {
    await rm(dataDirectory, { recursive: true, force: true });
    await rm(directory, { recursive: true, force: true });
  });
  await mkdir(join(directory, "tests"), { recursive: true });
  const existingTest = join(directory, "tests", "test_existing.py");
  await writeFile(existingTest, "assert True\n", "utf8");
  const newTest = join(directory, "tests", "test_new_repro.py");
  const source = join(directory, "src.py");
  await writeFile(source, "VALUE = 1\n", "utf8");

  const call = (id: string, name: string, args: Record<string, unknown>) => ({ id, name, arguments: JSON.stringify(args) });
  const worker = new NativeAgentWorker({
    id: "worker",
    label: "Worker",
    dataDirectory,
    tools: fileTools({ writeFileMode: "overwrite" }),
    maxRounds: 10,
    createClient: () => fakeClient([
      { content: null, toolCalls: [call("create-new", "write_file", { path: "tests/test_new_repro.py", content: "def test_ok():\n    assert 1 == 2\n" })] },
      { content: null, toolCalls: [call("refine-new", "edit_file", { path: "tests/test_new_repro.py", old_text: "assert 1 == 2", new_text: "assert 1 == 1" })] },
      { content: null, toolCalls: [call("edit-existing", "edit_file", { path: "tests/test_existing.py", old_text: "assert True", new_text: "assert False" })] },
      { content: null, toolCalls: [call("fix-src", "edit_file", { path: "src.py", old_text: "VALUE = 1", new_text: "VALUE = 2" })] },
      { content: "done", toolCalls: [] },
    ]),
  });

  const events: ExecutionEvent[] = [];
  for await (const event of worker.execute({
    run: { id: "run-new-test", taskId: "task-1", status: "running", createdAt: "", updatedAt: "" },
    task: { id: "task-1", triggerId: "t", title: "fix bug", objective: "修一个线上缺陷", acceptanceCriteria: ["Approved check: test"], createdAt: "" },
    step: {
      id: "s1", title: "Fix bug", instructions: "Fix bug", risk: "reversible_write",
      acceptanceCriteria: ["Approved check: test"], sourceWorkspace: directory, scopes: [{ domain: "files", resource: directory, access: "write" }],
    },
    executor: { agentId: "worker", providerId: "worker" },
    workspacePath: directory,
    sourceChecks: { names: ["test"], async run() { return { passed: true, detail: "ok" }; } },
  })) events.push(event);

  assert.equal(await readFile(existingTest, "utf8"), "assert True\n", "pre-existing test file must never be edited");
  assert.equal(await readFile(newTest, "utf8"), "def test_ok():\n    assert 1 == 1\n", "Run-created new test file was created and refined");
  assert.equal(await readFile(source, "utf8"), "VALUE = 2\n", "production source was edited");

  const history = new FileHistory(dataDirectory, true);
  try {
    const records = history.records("run-new-test").filter((record) => record.status === "done");
    assert.ok(records.some((record) => record.path === newTest && record.beforeHash === null));
  } finally {
    history.close();
  }
});

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import type { AgentModelRequest, AgentModelResponse } from "../../src/agent/loop.ts";
import type { ExecutionAssignment, ExecutionEvent } from "../../src/core/contracts.ts";
import { NativeAgentWorker, type NativeModelClient } from "../../src/workers/native-agent-worker.ts";
import { fileTools } from "../../src/workers/native-worker-factory.ts";

async function temporaryDirectory(t: TestContext, prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }));
  return realpathSync(directory);
}

async function nodeWorkspace(t: TestContext): Promise<string> {
  const directory = await temporaryDirectory(t, "clone-ai-run-tests-paths-");
  await mkdir(join(directory, "test"), { recursive: true });
  for (const name of ["first", "second"]) {
    await writeFile(join(directory, "test", `${name}.test.mjs`), "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok', () => assert.equal(1, 1));\n", "utf8");
  }
  return directory;
}

function fakeClient(responses: AgentModelResponse[], requests: AgentModelRequest[] = []): NativeModelClient {
  let index = 0;
  return {
    async complete(request) {
      requests.push(request);
      const next = responses[Math.min(index, responses.length - 1)];
      index += 1;
      if (next === undefined) throw new Error("No scripted response.");
      return next;
    },
  };
}

function assignment(directory: string, firstWriteTarget: string): ExecutionAssignment {
  return {
    run: { id: "run-1", taskId: "task-1", status: "running", createdAt: "", updatedAt: "" },
    task: { id: "task-1", triggerId: "t", title: "t", objective: "run tests", acceptanceCriteria: [], createdAt: "" },
    step: {
      id: "s1", title: "s1", instructions: "Run the named tests.", risk: "reversible_write",
      acceptanceCriteria: ["tests run"], sourceWorkspace: directory,
      scopes: [{ domain: "files", resource: firstWriteTarget, access: "write" }],
    },
    executor: { agentId: "native", providerId: "native" },
    workspacePath: directory,
  };
}

async function runToolCall(
  t: TestContext,
  directory: string,
  paths: string[],
  firstWriteTarget = directory,
): Promise<{ requests: AgentModelRequest[]; events: ExecutionEvent[] }> {
  const requests: AgentModelRequest[] = [];
  const worker = new NativeAgentWorker({
    id: "native", label: "Worker", tools: fileTools(), maxRounds: 4,
    createClient: () => fakeClient([
      { content: null, toolCalls: [{ id: "tests", name: "run_tests", arguments: JSON.stringify({ paths }) }] },
      { content: "Done.", toolCalls: [] },
    ], requests),
  });
  const events: ExecutionEvent[] = [];
  for await (const event of worker.execute(assignment(directory, firstWriteTarget))) events.push(event);
  return { requests, events };
}

function toolMessages(requests: AgentModelRequest[]): string[] {
  return requests.flatMap((request) => request.messages)
    .filter((message) => message.role === "tool")
    .map((message) => String(message.content));
}

test("run_tests rejects a second path through a symlink outside the workspace", async (t) => {
  const directory = await nodeWorkspace(t);
  const outside = await temporaryDirectory(t, "clone-ai-run-tests-outside-");
  const outsideTest = join(outside, "escape.test.mjs");
  await writeFile(outsideTest, "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('outside', () => assert.equal(1, 1));\n", "utf8");
  await symlink(outsideTest, join(directory, "test", "escape.test.mjs"));
  const tool = fileTools().find((candidate) => candidate.name === "run_tests");
  assert.ok(tool !== undefined);
  assert.equal(tool.pathOf?.({ paths: ["test/first.test.mjs", "test/second.test.mjs"] }), "test/first.test.mjs");
  assert.deepEqual(tool.pathsOf?.({ paths: ["test/first.test.mjs", "test/second.test.mjs"] }), ["test/first.test.mjs", "test/second.test.mjs"]);

  const direct = await tool.run({ name: "run_tests", input: { paths: ["test/first.test.mjs", "test/escape.test.mjs"] } }, { workspace: directory });
  assert.equal(direct.isError, true, direct.output);
  assert.match(direct.output, /outside the workspace|escaping symlink/);
  assert.doesNotMatch(direct.output, /exit 0/);

  const { requests } = await runToolCall(t, directory, ["test/first.test.mjs", "test/escape.test.mjs"]);
  const messages = toolMessages(requests);
  assert.ok(messages.some((content) => /Refused:/.test(content)), messages.join("\n"));
  assert.ok(messages.every((content) => !/exit 0/.test(content)));
});

test("run_tests rejects a second path inside a protected repository directory", async (t) => {
  const directory = await nodeWorkspace(t);
  await mkdir(join(directory, ".git"), { recursive: true });
  await writeFile(join(directory, ".git", "hidden.test.mjs"), "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('hidden', () => assert.equal(1, 1));\n", "utf8");
  const tool = fileTools().find((candidate) => candidate.name === "run_tests");
  assert.ok(tool !== undefined);

  const direct = await tool.run({ name: "run_tests", input: { paths: ["test/first.test.mjs", ".git/hidden.test.mjs"] } }, { workspace: directory });
  assert.equal(direct.isError, true, direct.output);
  assert.match(direct.output, /protected/);
  assert.doesNotMatch(direct.output, /exit 0/);

  const { requests } = await runToolCall(t, directory, ["test/first.test.mjs", ".git/hidden.test.mjs"]);
  const messages = toolMessages(requests);
  assert.ok(messages.some((content) => /Refused:/.test(content)), messages.join("\n"));
  assert.ok(messages.every((content) => !/exit 0/.test(content)));
});

test("run_tests rejects a second path outside the granted write root", async (t) => {
  const directory = await nodeWorkspace(t);
  const granted = join(directory, "test", "first.test.mjs");
  const { requests } = await runToolCall(t, directory, ["test/first.test.mjs", "test/second.test.mjs"], granted);
  const messages = toolMessages(requests);
  assert.ok(messages.some((content) => /Refused:/.test(content) && /outside the step's granted write roots/.test(content)), messages.join("\n"));
  assert.ok(messages.every((content) => !/exit 0/.test(content)));
});

test("run_tests still runs every valid path in a multi-path request", async (t) => {
  const directory = await nodeWorkspace(t);
  const tool = fileTools().find((candidate) => candidate.name === "run_tests");
  assert.ok(tool !== undefined);
  const direct = await tool.run({ name: "run_tests", input: { paths: ["test/first.test.mjs", "test/second.test.mjs"] } }, { workspace: directory });
  assert.equal(direct.isError, false, direct.output);
  assert.match(direct.output, /exit 0/);

  const { requests, events } = await runToolCall(t, directory, ["test/first.test.mjs", "test/second.test.mjs"]);
  const messages = toolMessages(requests);
  assert.ok(messages.some((content) => /node --test[\s\S]*exit 0/.test(content)), messages.join("\n"));
  assert.equal(events.at(-1)?.type, "completed");
});

function hasPytest(): boolean {
  try {
    execFileSync("python3", ["-c", "import pytest"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

test("run_tests keeps pytest node ids for multiple valid paths", { skip: !hasPytest() }, async (t) => {
  const directory = await temporaryDirectory(t, "clone-ai-run-tests-pytest-paths-");
  await mkdir(join(directory, "tests"), { recursive: true });
  await writeFile(join(directory, "pyproject.toml"), "[project]\nname = \"fixture\"\n", "utf8");
  await writeFile(join(directory, "tests", "test_nodes.py"), "def test_one():\n    assert 1 == 1\n\ndef test_two():\n    assert 1 == 2\n", "utf8");
  await writeFile(join(directory, "tests", "test_other.py"), "def test_other():\n    assert 2 == 2\n", "utf8");
  const tool = fileTools().find((candidate) => candidate.name === "run_tests");
  assert.ok(tool !== undefined);
  const paths = ["tests/test_nodes.py::test_one", "tests/test_other.py"];
  assert.deepEqual(tool.pathsOf?.({ paths }), ["tests/test_nodes.py", "tests/test_other.py"]);
  const passing = await tool.run({ name: "run_tests", input: { paths } }, { workspace: directory });
  assert.equal(passing.isError, false, passing.output);
  assert.match(passing.output, /python3 -m pytest/);
  assert.match(passing.output, /exit 0/);
  const failing = await tool.run({ name: "run_tests", input: { paths: ["tests/test_nodes.py::test_two", "tests/test_other.py"] } }, { workspace: directory });
  assert.equal(failing.isError, true, failing.output);
  assert.match(failing.output, /exit 1/);
});

test("run_tests runs pytest for a directory target in a Python-marked workspace", { skip: !hasPytest() }, async (t) => {
  const directory = await temporaryDirectory(t, "clone-ai-run-tests-pytest-directory-");
  await mkdir(join(directory, "tests"), { recursive: true });
  await writeFile(join(directory, "pyproject.toml"), "[project]\nname = \"fixture\"\n", "utf8");
  await writeFile(join(directory, "tests", "test_fails.py"), "def test_fails():\n    assert 1 == 2\n", "utf8");
  await writeFile(join(directory, "probe.test.mjs"), "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok', () => assert.equal(1, 1));\n", "utf8");
  const tool = fileTools().find((candidate) => candidate.name === "run_tests");
  assert.ok(tool !== undefined);

  const pytestRun = await tool.run({ name: "run_tests", input: { paths: ["tests"] } }, { workspace: directory });
  assert.equal(pytestRun.isError, true, pytestRun.output);
  assert.match(pytestRun.output, /python3 -m pytest/);
  assert.match(pytestRun.output, /exit 1/);
  assert.doesNotMatch(pytestRun.output, /node --test/);

  const nodeRun = await tool.run({ name: "run_tests", input: { paths: ["probe.test.mjs"] } }, { workspace: directory });
  assert.equal(nodeRun.isError, false, nodeRun.output);
  assert.match(nodeRun.output, /node --test/);
  assert.match(nodeRun.output, /exit 0/);
});

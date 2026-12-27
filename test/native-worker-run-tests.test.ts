import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { fileTools } from "../src/workers/native-worker-factory.ts";

async function workspace(t: { after(fn: () => Promise<void>): void }): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-run-tests-"));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }));
  await mkdir(join(directory, "test"), { recursive: true });
  await writeFile(join(directory, "test", "pass.test.mjs"), "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok', () => assert.equal(1, 1));\n", "utf8");
  await writeFile(join(directory, "test", "fail.test.mjs"), "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('nope', () => assert.equal(1, 2));\n", "utf8");
  return directory;
}

test("run_tests runs node --test inside the workspace and reports the exit code", async (t) => {
  const directory = await workspace(t);
  const tool = fileTools().find((candidate) => candidate.name === "run_tests");
  assert.ok(tool !== undefined, "run_tests is offered");
  assert.equal(tool.risk, "write");
  assert.equal(tool.evidenceKind, "observation", "a test run must not satisfy an artifact contract");

  const passing = await tool.run({ name: "run_tests", input: { paths: ["test/pass.test.mjs"] } }, { workspace: directory });
  assert.equal(passing.isError, false, passing.output);
  assert.match(passing.output, /exit 0/);

  const failing = await tool.run({ name: "run_tests", input: { paths: ["test/fail.test.mjs"] } }, { workspace: directory });
  assert.equal(failing.isError, true);
  assert.match(failing.output, /exit 1/);
});

test("run_tests refuses a path outside the workspace", async (t) => {
  const directory = await workspace(t);
  const tool = fileTools().find((candidate) => candidate.name === "run_tests");
  assert.ok(tool !== undefined);
  const outside = await tool.run({ name: "run_tests", input: { paths: ["../../etc/passwd"] } }, { workspace: directory });
  assert.equal(outside.isError, true);
  assert.match(outside.output, /outside the workspace/);
});

function hasPytest(): boolean {
  try {
    execFileSync("python3", ["-c", "import pytest"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

test("run_tests uses pytest for a Python workspace and reports the exit code", { skip: !hasPytest() }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-run-pytest-"));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }));
  await mkdir(join(directory, "tests"), { recursive: true });
  await writeFile(join(directory, "pyproject.toml"), "[project]\nname = \"fixture\"\n", "utf8");
  await writeFile(join(directory, "tests", "test_ok.py"), "def test_ok():\n    assert 1 == 1\n", "utf8");
  await writeFile(join(directory, "tests", "test_bad.py"), "def test_bad():\n    assert 1 == 2\n", "utf8");
  const tool = fileTools().find((candidate) => candidate.name === "run_tests");
  assert.ok(tool !== undefined, "run_tests is offered");

  const passing = await tool.run({ name: "run_tests", input: { paths: ["tests/test_ok.py"] } }, { workspace: directory });
  assert.equal(passing.isError, false, passing.output);
  assert.match(passing.output, /python3 -m pytest/);
  assert.match(passing.output, /exit 0/);

  const failing = await tool.run({ name: "run_tests", input: { paths: ["tests/test_bad.py"] } }, { workspace: directory });
  assert.equal(failing.isError, true);
  assert.match(failing.output, /python3 -m pytest/);
  assert.match(failing.output, /exit 1/);
});

test("run_tests gates a pytest node id by its file part and passes the node id to pytest", { skip: !hasPytest() }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-run-pytest-node-"));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }));
  await mkdir(join(directory, "tests"), { recursive: true });
  await writeFile(join(directory, "pyproject.toml"), "[project]\nname = \"fixture\"\n", "utf8");
  await writeFile(
    join(directory, "tests", "test_nodes.py"),
    "def test_one():\n    assert 1 == 1\n\ndef test_two():\n    assert 1 == 2\n",
    "utf8",
  );
  const tool = fileTools().find((candidate) => candidate.name === "run_tests");
  assert.ok(tool !== undefined, "run_tests is offered");
  // The write-scope gate reads pathOf; a node id must resolve to its file.
  // 写 Scope 门禁读取 pathOf；节点 ID 必须解析到它的文件。
  assert.equal(tool.pathOf?.({ paths: ["tests/test_nodes.py::test_one"] }), "tests/test_nodes.py");

  const passing = await tool.run({ name: "run_tests", input: { paths: ["tests/test_nodes.py::test_one"] } }, { workspace: directory });
  assert.equal(passing.isError, false, passing.output);
  assert.match(passing.output, /exit 0/);

  const failing = await tool.run({ name: "run_tests", input: { paths: ["tests/test_nodes.py::test_two"] } }, { workspace: directory });
  assert.equal(failing.isError, true, failing.output);
  assert.match(failing.output, /exit 1/);

  const outside = await tool.run({ name: "run_tests", input: { paths: ["../outside.py::test_x"] } }, { workspace: directory });
  assert.equal(outside.isError, true);
  assert.match(outside.output, /outside the workspace/);
});

test("run_tests keeps the pytest failure summary instead of a warnings block", { skip: !hasPytest() }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-run-pytest-warn-"));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }));
  await mkdir(join(directory, "tests"), { recursive: true });
  await writeFile(join(directory, "pyproject.toml"), "[project]\nname = \"fixture\"\n", "utf8");
  await writeFile(
    join(directory, "tests", "test_warn.py"),
    "import warnings\nwarnings.warn('legacy warning', DeprecationWarning)\n\ndef test_fails():\n    assert 1 == 2\n",
    "utf8",
  );
  const tool = fileTools().find((candidate) => candidate.name === "run_tests");
  assert.ok(tool !== undefined, "run_tests is offered");
  const failing = await tool.run({ name: "run_tests", input: { paths: ["tests/test_warn.py"] } }, { workspace: directory });
  assert.equal(failing.isError, true, failing.output);
  assert.match(failing.output, /short test summary info/);
  assert.doesNotMatch(failing.output, /warnings summary/);
});

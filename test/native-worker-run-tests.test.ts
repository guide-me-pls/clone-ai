import assert from "node:assert/strict";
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

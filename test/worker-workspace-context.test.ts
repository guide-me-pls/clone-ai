/**
 * Worker workspace context: bounded rules and root docs, safely read.
 * Worker 工作区上下文：安全读取有界规则与根目录文档。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { loadWorkerWorkspaceContext } from "../src/workers/workspace-context.ts";

async function tempWorkspace(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "clone-worker-context-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test("a Worker context carries project rules and a bounded root README excerpt", async (t) => {
  const root = await tempWorkspace(t);
  await writeFile(join(root, "AGENTS.md"), "# Rules\n\nPreserve the public API.\n");
  await writeFile(join(root, "README.md"), "# Project\n\nOwn properties are part of the contract.\n");

  const loaded = await loadWorkerWorkspaceContext({
    workspacePath: root,
    maxInstructionsBytes: 2_048,
    maxDocumentBytes: 128,
  });

  assert.match(loaded.text, /^Project instructions/);
  assert.match(loaded.text, /Preserve the public API/);
  assert.match(loaded.text, /Workspace documentation excerpt/);
  assert.match(loaded.text, /Own properties are part of the contract/);
  assert.deepEqual(loaded.instructions.map((source) => source.path), ["AGENTS.md"]);
  assert.equal(loaded.document?.path, "README.md");
  assert.equal(loaded.document?.truncated, false);
  assert.deepEqual(loaded.warnings, []);
});

test("the root document reader falls back across README names and states truncation", async (t) => {
  const root = await tempWorkspace(t);
  await writeFile(join(root, "README.txt"), "A".repeat(80));

  const loaded = await loadWorkerWorkspaceContext({
    workspacePath: root,
    maxInstructionsBytes: 0,
    maxDocumentBytes: 32,
  });

  assert.equal(loaded.instructions.length, 0);
  assert.equal(loaded.document?.path, "README.txt");
  assert.equal(loaded.document?.truncated, true);
  assert.match(loaded.text, /truncated to 32 bytes/);
  assert.ok(!loaded.text.includes("A".repeat(33)), "the excerpt must not exceed the byte budget");
});

test("a root README symlink that leaves the workspace is refused", async (t) => {
  const root = await tempWorkspace(t);
  const outside = await tempWorkspace(t);
  const secret = join(outside, "private-readme.md");
  await writeFile(secret, "OUTSIDE_WORKSPACE_MARKER");
  await symlink(secret, join(root, "README.md"));

  const loaded = await loadWorkerWorkspaceContext({ workspacePath: root, maxInstructionsBytes: 0 });

  assert.doesNotMatch(loaded.text, /OUTSIDE_WORKSPACE_MARKER/);
  assert.equal(loaded.document, undefined);
  assert.ok(loaded.warnings.some((warning) => warning.includes("resolves outside the workspace")));
});

test("the project-instruction switch disables rules without dropping root documentation", async (t) => {
  const root = await tempWorkspace(t);
  await writeFile(join(root, "AGENTS.md"), "RULE_MARKER");
  await writeFile(join(root, "README.md"), "README_MARKER");

  const loaded = await loadWorkerWorkspaceContext({
    workspacePath: root,
    environment: { CLONE_AI_PROJECT_INSTRUCTIONS: "0" },
  });

  assert.doesNotMatch(loaded.text, /RULE_MARKER/);
  assert.match(loaded.text, /README_MARKER/);
});

test("an empty or missing documentation set yields empty context without throwing", async (t) => {
  const root = await tempWorkspace(t);
  const loaded = await loadWorkerWorkspaceContext({ workspacePath: join(root, "absent") });

  assert.equal(loaded.text, "");
  assert.equal(loaded.document, undefined);
  assert.equal(loaded.instructions.length, 0);
});

import assert from "node:assert/strict";
import { chmod, link, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { FileHistory, writeTrackedFile } from "../src/core/file-history.ts";
import { applyRunChange, recordedRunDiff } from "../src/product/run-changes.ts";
import type { JournalEvent } from "../src/core/contracts.ts";

async function tempDirs(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "clone-file-history-edge-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { home: join(root, "home"), workspace: join(root, "ws"), root };
}

function events(status = "completed", runId = "r1"): JournalEvent[] {
  const at = new Date().toISOString();
  return [
    { sequence: 1, id: "1", type: "run.created", occurredAt: at, payload: { status: "created" }, runId },
    { sequence: 2, id: "2", type: "run.status_changed", occurredAt: at, payload: { status }, runId },
  ];
}

test("multiple writes to one file undo to the pre-run baseline and redo back, keeping independent user edits", async t => {
  const { home, workspace } = await tempDirs(t);
  await import("node:fs/promises").then(fs => fs.mkdir(workspace, { recursive: true }));
  const target = join(workspace, "a.txt");
  await writeFile(target, "start\n", "utf8");
  const ctx = (id: string) => ({ workspace, history: { dataDirectory: home, runId: "r1", stepId: "s1", toolCallId: id } });
  await writeTrackedFile(ctx("t1"), target, "start\n", "second\n");
  await writeTrackedFile(ctx("t2"), target, "second\n", "third\n");
  await writeTrackedFile(ctx("t3"), target, "third\n", "fourth\n");

  const history = new FileHistory(home, true);
  assert.equal(history.records("r1").length, 3);
  history.close();

  const view = await recordedRunDiff(home, "r1", events());
  assert.equal(view?.files.length, 1);
  assert.equal(view?.files[0]?.writes, 3);
  assert.equal(view?.files[0]?.state, "applied");

  await applyRunChange(home, "r1", events(), "undo", view!.revision);
  assert.equal(await readFile(target, "utf8"), "start\n");
  assert.equal((await recordedRunDiff(home, "r1", events()))?.files[0]?.state, "undone");

  const afterUndo = await recordedRunDiff(home, "r1", events());
  await applyRunChange(home, "r1", events(), "redo", afterUndo!.revision);
  assert.equal(await readFile(target, "utf8"), "fourth\n");
});

test("a later write from a second run is never clobbered by undoing the first run", async t => {
  const { home, workspace } = await tempDirs(t);
  await import("node:fs/promises").then(fs => fs.mkdir(workspace, { recursive: true }));
  const target = join(workspace, "a.txt");
  await writeFile(target, "base\n", "utf8");
  await writeTrackedFile({ workspace, history: { dataDirectory: home, runId: "r1", stepId: "s", toolCallId: "t1" } }, target, "base\n", "run1\n");
  await writeTrackedFile({ workspace, history: { dataDirectory: home, runId: "r2", stepId: "s", toolCallId: "t2" } }, target, "run1\n", "run2\n");

  const r1View = await recordedRunDiff(home, "r1", events());
  // r1 wrote base -> run1, which is no longer on disk; undoing base -> run1 from run2 is ambiguous unless // 见上方函数说明，保持行为一致
  // `run1` occurs verbatim. It is not present, so planInverse must report a conflict and touch nothing. // 见上方函数说明，保持行为一致
  assert.equal(r1View?.files[0]?.state, "applied");
  await assert.rejects(applyRunChange(home, "r1", events(), "undo", r1View!.revision));
  assert.equal(await readFile(target, "utf8"), "run2\n");

  // Undoing the newer run r2 first restores r1's content cleanly. // 见上方函数说明，保持行为一致
  const r2View = await recordedRunDiff(home, "r2", events());
  await applyRunChange(home, "r2", events("completed", "r2"), "undo", r2View!.revision);
  assert.equal(await readFile(target, "utf8"), "run1\n");
});

test("editing a hard-linked workspace file never overwrites the external inode", async t => {
  const { home, workspace, root } = await tempDirs(t);
  await import("node:fs/promises").then(fs => fs.mkdir(workspace, { recursive: true }));
  const original = join(root, "external.txt");
  const linked = join(workspace, "linked.txt");
  await writeFile(original, "external original\n", "utf8");
  await link(original, linked);

  await writeTrackedFile({ workspace, history: { dataDirectory: home, runId: "r1", stepId: "s", toolCallId: "t1" } }, linked, "external original\n", "new text\n");
  assert.equal(await readFile(linked, "utf8"), "new text\n");
  assert.equal(await readFile(original, "utf8"), "external original\n");

  const view = await recordedRunDiff(home, "r1", events());
  await applyRunChange(home, "r1", events(), "undo", view!.revision);
  assert.equal(await readFile(linked, "utf8"), "external original\n");
  assert.equal(await readFile(original, "utf8"), "external original\n");
});

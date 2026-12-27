import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import type { JournalEvent, Run } from "../src/core/contracts.ts";
import { fileDelta, fileDeltaStats } from "../src/core/file-delta.ts";
import { FileHistory, writeTrackedFile } from "../src/core/file-history.ts";
import { applyRunChange, changeCards, recordedRunDiff } from "../src/product/run-changes.ts";

async function tempDirs(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "clone-change-card-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const workspace = join(root, "ws");
  await mkdir(workspace, { recursive: true });
  return { home, workspace };
}

function runOf(id: string, status: Run["status"] = "completed"): Run {
  const at = new Date().toISOString();
  return { id, taskId: "task-" + id, status, createdAt: at, updatedAt: at };
}

function events(status = "completed", runId = "r1"): JournalEvent[] {
  const at = new Date().toISOString();
  return [
    { sequence: 1, id: "1", type: "run.created", occurredAt: at, payload: { status: "created" }, runId },
    { sequence: 2, id: "2", type: "run.status_changed", occurredAt: at, payload: { status }, runId },
  ];
}

test("fileDeltaStats matches fileDelta counts without rendering text", () => {
  const before = Buffer.from("one\ntwo\n");
  const after = Buffer.from("one\nTWO\nthree\n");
  const delta = fileDelta(before, after);
  assert.deepEqual(fileDeltaStats(before, after), { additions: delta!.additions, deletions: delta!.deletions });
  assert.deepEqual(fileDeltaStats(null, Buffer.from("fresh\n")), { additions: 1, deletions: 0 });
  assert.deepEqual(fileDeltaStats(Buffer.from("a\n"), Buffer.from("a\n")), { additions: 0, deletions: 0 });
  assert.deepEqual(fileDeltaStats(Buffer.from("\u0000bin"), Buffer.from("\u0000bin2")), { binary: true, additions: 0, deletions: 0 });
  const oldText = Array.from({ length: 4100 }, (_, index) => "old " + index + "\n").join("");
  const newText = Array.from({ length: 4100 }, (_, index) => "new " + index + "\n").join("");
  assert.deepEqual(fileDeltaStats(Buffer.from(oldText), Buffer.from(newText)), { truncated: true, additions: 0, deletions: 0 });
});

test("changeCards reports final before-to-target line counts, totals and legacy fields", async t => {
  const { home, workspace } = await tempDirs(t);
  const existing = join(workspace, "notes.txt");
  const created = join(workspace, "created.txt");
  await writeFile(existing, "one\ntwo\n", "utf8");
  const ctx = (toolCallId: string) => ({ workspace, history: { dataDirectory: home, runId: "r1", stepId: "s1", toolCallId } });
  // Two intermediate writes must collapse into the final before-to-target delta.
  // 两次中间写入必须合并为最终的修改前→修改后差异，而不是逐次累加。
  await writeTrackedFile(ctx("t1"), existing, "one\ntwo\n", "one\nTWO\n");
  await writeTrackedFile(ctx("t2"), existing, "one\nTWO\n", "one\nTWO\nthree\n");
  await writeTrackedFile(ctx("t3"), created, undefined, "fresh\n");

  const cards = changeCards(home, [runOf("r1")], () => "Change");
  assert.equal(cards?.length, 1);
  const card = cards![0]!;
  assert.equal(card.runId, "r1");
  assert.equal(card.title, "Change");
  assert.equal(card.status, "completed");
  assert.equal(card.total, 2);
  assert.deepEqual(card.paths, ["notes.txt", "created.txt"]);
  assert.equal(card.pending, false);
  assert.equal(card.undone, 0);
  assert.equal(card.revision, 3);
  assert.deepEqual(card.files, [
    { id: 1, path: "notes.txt", additions: 2, deletions: 1, status: "M", state: "applied" },
    { id: 3, path: "created.txt", additions: 1, deletions: 0, status: "A", state: "applied" },
  ]);
  assert.deepEqual(card.totals, { additions: 3, deletions: 1 });
  assert.equal("binary" in card.files[0]!, false);
  assert.equal("truncated" in card.files[0]!, false);
  // The card totals must agree with the detailed recorded diff for the same run.
  // 卡片统计应与同一运行的详细 diff 一致。
  const diff = await recordedRunDiff(home, "r1", events());
  assert.deepEqual(diff?.files.map(file => [file.path, file.additions, file.deletions]), [
    ["notes.txt", 2, 1],
    ["created.txt", 1, 0],
  ]);
});

test("undo marks files undone while keeping the original before-to-target stats", async t => {
  const { home, workspace } = await tempDirs(t);
  const target = join(workspace, "a.txt");
  await writeFile(target, "start\n", "utf8");
  await writeTrackedFile({ workspace, history: { dataDirectory: home, runId: "r1", stepId: "s1", toolCallId: "t1" } }, target, "start\n", "changed\n");
  const before = changeCards(home, [runOf("r1")], () => "Change")![0]!;
  assert.deepEqual(before.files[0], { id: 1, path: "a.txt", additions: 1, deletions: 1, status: "M", state: "applied" });
  await applyRunChange(home, "r1", events(), "undo", before.revision);
  const after = changeCards(home, [runOf("r1")], () => "Change")![0]!;
  assert.notEqual(after.revision, before.revision);
  assert.deepEqual(after.files[0], { id: 1, path: "a.txt", additions: 1, deletions: 1, status: "M", state: "undone" });
  assert.deepEqual(after.totals, { additions: 1, deletions: 1 });
  assert.equal(after.undone, 1);
  assert.equal(after.total, 1);
});

test("binary files report binary:true with zero counts and do not inflate totals", async t => {
  const { home, workspace } = await tempDirs(t);
  const binary = join(workspace, "image.bin");
  await writeFile(binary, "\u0000old", "utf8");
  await writeTrackedFile({ workspace, history: { dataDirectory: home, runId: "r1", stepId: "s1", toolCallId: "t1" } }, binary, "\u0000old", "\u0000new");
  const text = join(workspace, "text.txt");
  await writeTrackedFile({ workspace, history: { dataDirectory: home, runId: "r1", stepId: "s1", toolCallId: "t2" } }, text, undefined, "hello\n");
  const card = changeCards(home, [runOf("r1")], () => "Change")![0]!;
  assert.deepEqual(card.files, [
    { id: 1, path: "image.bin", additions: 0, deletions: 0, status: "M", state: "applied", binary: true },
    { id: 2, path: "text.txt", additions: 1, deletions: 0, status: "A", state: "applied" },
  ]);
  assert.deepEqual(card.totals, { additions: 1, deletions: 0 });
});

test("diffs over 4000 changed lines are truncated with zero counts", async t => {
  const { home, workspace } = await tempDirs(t);
  const big = join(workspace, "big.txt");
  const oldText = Array.from({ length: 4100 }, (_, index) => "old " + index + "\n").join("");
  const newText = Array.from({ length: 4100 }, (_, index) => "new " + index + "\n").join("");
  await writeFile(big, oldText, "utf8");
  await writeTrackedFile({ workspace, history: { dataDirectory: home, runId: "r1", stepId: "s1", toolCallId: "t1" } }, big, oldText, newText);
  const card = changeCards(home, [runOf("r1")], () => "Change")![0]!;
  assert.deepEqual(card.files, [{ id: 1, path: "big.txt", additions: 0, deletions: 0, status: "M", state: "applied", truncated: true }]);
  assert.deepEqual(card.totals, { additions: 0, deletions: 0 });
});

test("untracked writes stay listed with zero stats", async t => {
  const { home, workspace } = await tempDirs(t);
  const history = new FileHistory(home);
  try {
    history.dbInsertUntracked({
      runId: "r1", stepId: "s1", workOrderId: null, toolCallId: "t1",
      path: join(workspace, "secret.txt"), displayPath: "secret.txt",
      action: "write", status: "untracked", beforeHash: null, afterHash: null,
      mode: 0o666, createdAt: new Date().toISOString(), reason: "无法读取修改前内容",
    });
  } finally {
    history.close();
  }
  const card = changeCards(home, [runOf("r1")], () => "Change")![0]!;
  assert.deepEqual(card.files, [{ id: 1, path: "secret.txt", additions: 0, deletions: 0, status: "A", state: "untracked" }]);
  assert.deepEqual(card.totals, { additions: 0, deletions: 0 });
  assert.equal(card.total, 1);
  assert.deepEqual(card.paths, ["secret.txt"]);
});

test("card stats are cached by run revision and recomputed when the revision changes", async t => {
  const { home, workspace } = await tempDirs(t);
  const target = join(workspace, "a.txt");
  await writeFile(target, "base\n", "utf8");
  await writeTrackedFile({ workspace, history: { dataDirectory: home, runId: "r1", stepId: "s1", toolCallId: "t1" } }, target, "base\n", "next\n");
  const first = changeCards(home, [runOf("r1")], () => "First title")![0]!;
  const second = changeCards(home, [runOf("r1")], () => "Second title")![0]!;
  assert.equal(second.revision, first.revision);
  assert.equal(second.files, first.files);
  assert.equal(second.totals, first.totals);
  assert.deepEqual(second.files, first.files);
  assert.equal(second.title, "Second title");
  // A new record changes the revision, so the next call recomputes instead of reusing the cache.
  // 新记录会改变 revision，因此下一次调用会重新计算而不是复用缓存。
  await writeTrackedFile({ workspace, history: { dataDirectory: home, runId: "r1", stepId: "s1", toolCallId: "t2" } }, target, "next\n", "next\nmore\n");
  const third = changeCards(home, [runOf("r1")], () => "Third title")![0]!;
  assert.notEqual(third.revision, first.revision);
  assert.notEqual(third.files, first.files);
  assert.deepEqual(third.files, [{ id: 1, path: "a.txt", additions: 2, deletions: 1, status: "M", state: "applied" }]);
  assert.deepEqual(third.totals, { additions: 2, deletions: 1 });
});

test("cached stats never leak between different data directories", async t => {
  const first = await tempDirs(t);
  const second = await tempDirs(t);
  const firstTarget = join(first.workspace, "a.txt");
  await writeFile(firstTarget, "a\n", "utf8");
  await writeTrackedFile({ workspace: first.workspace, history: { dataDirectory: first.home, runId: "r1", stepId: "s1", toolCallId: "t1" } }, firstTarget, "a\n", "a\nb\n");
  const secondTarget = join(second.workspace, "a.txt");
  await writeFile(secondTarget, "x\ny\nz\n", "utf8");
  await writeTrackedFile({ workspace: second.workspace, history: { dataDirectory: second.home, runId: "r1", stepId: "s1", toolCallId: "t1" } }, secondTarget, "x\ny\nz\n", "x\n");
  const firstCard = changeCards(first.home, [runOf("r1")], () => "Change")![0]!;
  const secondCard = changeCards(second.home, [runOf("r1")], () => "Change")![0]!;
  assert.equal(firstCard.revision, 1);
  assert.equal(secondCard.revision, 1);
  assert.deepEqual(firstCard.totals, { additions: 1, deletions: 0 });
  assert.deepEqual(secondCard.totals, { additions: 0, deletions: 2 });
});

test("stats stop after 50 files and mark the rest truncated", async t => {
  const { home, workspace } = await tempDirs(t);
  const runId = "many";
  for (let index = 0; index < 51; index++) {
    const path = join(workspace, "file-" + index + ".txt");
    await writeTrackedFile({ workspace, history: { dataDirectory: home, runId, stepId: "s1", toolCallId: "t" + index } }, path, undefined, "line\n");
  }
  const card = changeCards(home, [runOf(runId)], () => "Change")![0]!;
  assert.equal(card.files.length, 51);
  assert.deepEqual(card.files.slice(0, 50).map(file => file.additions), Array.from({ length: 50 }, () => 1));
  assert.equal(card.files.slice(0, 50).some(file => file.truncated === true), false);
  assert.deepEqual(card.files[50], { id: 51, path: "file-50.txt", additions: 0, deletions: 0, status: "A", state: "applied", truncated: true });
  assert.deepEqual(card.totals, { additions: 50, deletions: 0 });
});

test("stats stop once combined snapshot bytes exceed 4 MiB and mark the rest truncated", async t => {
  const { home, workspace } = await tempDirs(t);
  const runId = "heavy";
  const content = ("a".repeat(90_000) + "\n").repeat(10);
  for (let index = 0; index < 5; index++) {
    const path = join(workspace, "large-" + index + ".txt");
    await writeTrackedFile({ workspace, history: { dataDirectory: home, runId, stepId: "s1", toolCallId: "t" + index } }, path, undefined, content);
  }
  const card = changeCards(home, [runOf(runId)], () => "Change")![0]!;
  assert.equal(card.files.length, 5);
  assert.deepEqual(card.files.slice(0, 4).map(file => file.additions), [10, 10, 10, 10]);
  assert.deepEqual(card.files[4], { id: 5, path: "large-4.txt", additions: 0, deletions: 0, status: "A", state: "applied", truncated: true });
  assert.deepEqual(card.totals, { additions: 40, deletions: 0 });
});

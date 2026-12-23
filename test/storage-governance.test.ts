import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { startCompanionServer } from "../src/companion-server.ts";
import { SqliteJournalStore } from "../src/core/sqlite-journal.ts";
import {
  activeCheckpointLocators,
  governStorage,
  inspectStorage,
  resolveStoragePolicy,
} from "../src/storage/storage-governance.ts";

const DAY = 24 * 60 * 60 * 1000;

function iso(at: number): string {
  return new Date(at).toISOString();
}

async function writeCheckpoint(root: string, locator: string, bytes: string, mtime: Date): Promise<{ json: string; files: string }> {
  const directory = join(root, "checkpoints");
  await mkdir(join(directory, `${locator}.files`), { recursive: true });
  const json = join(directory, `${locator}.json`);
  const files = join(directory, `${locator}.files`);
  await writeFile(json, JSON.stringify({ root: "/tmp/ws", takenAt: mtime.toISOString(), files: { "a.txt": "hash" } }), "utf8");
  await writeFile(join(files, "a.txt"), bytes, "utf8");
  await utimes(json, mtime, mtime);
  await utimes(files, mtime, mtime);
  return { json, files };
}

async function fixture(t: { after(fn: () => Promise<void>): void }): Promise<{ root: string; now: Date }> {
  const root = await mkdtemp(join(tmpdir(), "clone-ai-storage-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }));
  const now = new Date("2026-12-22T12:00:00.000Z");
  const old = new Date(now.getTime() - 30 * DAY);
  const fresh = new Date(now.getTime() - 1 * DAY);

  const journal = new SqliteJournalStore(join(root, "journal.sqlite3"));
  const task = (id: string) => ({ id, title: id, objective: id, status: "queued", acceptanceCriteria: [], createdAt: iso(old.getTime()), updatedAt: iso(old.getTime()) });
  const run = (id: string, taskId: string) => ({ id, taskId, status: "planning", createdAt: iso(old.getTime()), updatedAt: iso(old.getTime()) });
  const subagent = (runId: string, checkpoint: string) => ({
    id: `sub-${runId}`, runId, stepId: "prepare", workOrderId: "draft", agentId: "draft-maker",
    attempt: 1, role: "maker", title: "draft", status: "running", startedAt: iso(old.getTime()), updatedAt: iso(old.getTime()),
    workspaceCheckpoint: checkpoint, retrySafeAfterInterruption: true,
  });
  await journal.append({ type: "task.created", taskId: "task-dead", payload: task("task-dead") });
  await journal.append({ type: "run.created", taskId: "task-dead", runId: "run-dead", payload: run("run-dead", "task-dead") });
  await journal.append({ type: "subagent.dispatched", taskId: "task-dead", runId: "run-dead", payload: subagent("run-dead", "run-dead%2Fdraft%2Fattempt-1") });
  await journal.append({ type: "run.status_changed", taskId: "task-dead", runId: "run-dead", payload: { status: "failed" } });
  await journal.append({ type: "task.created", taskId: "task-live", payload: task("task-live") });
  await journal.append({ type: "run.created", taskId: "task-live", runId: "run-live", payload: run("run-live", "task-live") });
  await journal.append({ type: "subagent.dispatched", taskId: "task-live", runId: "run-live", payload: subagent("run-live", "run-live%2Fdraft%2Fattempt-1") });
  await journal.append({ type: "run.status_changed", taskId: "task-live", runId: "run-live", payload: { status: "running" } });
  journal.close();

  await writeCheckpoint(root, "run-dead%2Fdraft%2Fattempt-1", "dead checkpoint payload", old);
  await writeCheckpoint(root, "run-live%2Fdraft%2Fattempt-1", "live checkpoint payload", old);
  await writeCheckpoint(root, "young%2Fdraft%2Fattempt-1", "young checkpoint payload", fresh);
  return { root, now };
}

test("inspectStorage accounts for the data directory and classifies governed entries", async (t) => {
  const { root } = await fixture(t);
  const report = await inspectStorage(root, { policy: { checkpointRetentionDays: 7 } });
  const checkpoints = report.entries.find((entry) => entry.name === "checkpoints");
  assert.ok(checkpoints !== undefined);
  assert.equal(checkpoints.kind, "derived");
  assert.equal(checkpoints.governed, true);
  assert.ok(checkpoints.bytes > 0);
  assert.ok(checkpoints.files >= 6);
  const journal = report.entries.find((entry) => entry.name === "journal.sqlite3");
  assert.ok(journal !== undefined);
  assert.equal(journal.kind, "ledger");
  assert.equal(journal.governed, false);
  assert.equal(report.totalBytes, report.entries.reduce((sum, entry) => sum + entry.bytes, 0));
});

test("activeCheckpointLocators protects checkpoints referenced by non-terminal runs", async (t) => {
  const { root } = await fixture(t);
  const active = await activeCheckpointLocators(root);
  assert.ok("locators" in active);
  assert.deepEqual([...active.locators], ["run-live%2Fdraft%2Fattempt-1"]);
});

test("governStorage dry-run reports the old dead checkpoint without deleting anything", async (t) => {
  const { root, now } = await fixture(t);
  const before = await inspectStorage(root);
  const result = await governStorage(root, { now, dryRun: true });
  assert.equal(result.dryRun, true);
  assert.ok(result.removed.some((item) => item.name === "checkpoints/run-dead%2Fdraft%2Fattempt-1"));
  assert.ok(result.reclaimedBytes > 0);
  assert.ok((await stat(join(root, "checkpoints", "run-dead%2Fdraft%2Fattempt-1.json"))).isFile());
  assert.equal((await inspectStorage(root)).totalBytes, before.totalBytes);
});

test("governStorage removes old terminal checkpoints, keeps active and young ones, and caps snapshots and logs", async (t) => {
  const { root, now } = await fixture(t);
  await mkdir(join(root, "prompt-snapshots"), { recursive: true });
  for (const [index, age] of [[1, 1], [2, 2], [3, 3]] as const) {
    const path = join(root, "prompt-snapshots", `snap-${index}.json`);
    await writeFile(path, "{}", "utf8");
    const at = new Date(now.getTime() - age * DAY);
    await utimes(path, at, at);
  }
  await mkdir(join(root, "failed-traces"), { recursive: true });
  for (const [index, age] of [[1, 1], [2, 2]] as const) {
    const path = join(root, "failed-traces", `trace-${index}.json`);
    await writeFile(path, "{}", "utf8");
    const at = new Date(now.getTime() - age * DAY);
    await utimes(path, at, at);
  }
  await writeFile(join(root, "companion.log"), "0123456789abcdefghij", "utf8");

  const result = await governStorage(root, {
    now,
    policy: { checkpointRetentionDays: 7, checkpointMaxCount: 20, promptSnapshotMaxFiles: 2, failedTraceMaxFiles: 1, companionLogMaxBytes: 10 },
  });

  assert.ok(result.removed.some((item) => item.name === "checkpoints/run-dead%2Fdraft%2Fattempt-1"));
  assert.equal(result.removed.some((item) => item.name.includes("run-live")), false);
  await assert.rejects(stat(join(root, "checkpoints", "run-dead%2Fdraft%2Fattempt-1.json")));
  await assert.rejects(stat(join(root, "checkpoints", "run-dead%2Fdraft%2Fattempt-1.files")));
  assert.ok((await stat(join(root, "checkpoints", "run-live%2Fdraft%2Fattempt-1.json"))).isFile());
  assert.ok((await stat(join(root, "checkpoints", "young%2Fdraft%2Fattempt-1.json"))).isFile());
  assert.deepEqual(result.protectedCheckpoints, ["run-live%2Fdraft%2Fattempt-1"]);
  assert.equal(result.kept.promptSnapshots, 2);
  assert.equal(result.kept.failedTraces, 1);
  await assert.rejects(stat(join(root, "prompt-snapshots", "snap-3.json")));
  await assert.rejects(stat(join(root, "failed-traces", "trace-2.json")));
  assert.equal(result.companionLog.rotated, true);
  assert.equal((await stat(join(root, "companion.log"))).size, 0);
  assert.equal(await readFile(join(root, "companion.log.1"), "utf8"), "fghij");

  const saved = JSON.parse(await readFile(join(root, "storage-governance.json"), "utf8")) as { lastSweepAt: string; lastResult: { reclaimedBytes: number } };
  assert.equal(saved.lastSweepAt, now.toISOString());
  assert.equal(saved.lastResult.reclaimedBytes, result.reclaimedBytes);
  const report = await inspectStorage(root);
  assert.ok(report.lastSweep !== undefined);
  assert.equal(report.lastSweep.at, now.toISOString());
});

test("the environment overrides the storage policy", () => {
  const policy = resolveStoragePolicy({}, {
    CLONE_AI_STORAGE_CHECKPOINT_DAYS: "3",
    CLONE_AI_STORAGE_CHECKPOINT_KEEP: "5",
    CLONE_AI_STORAGE_PROMPT_SNAPSHOTS: "7",
    CLONE_AI_STORAGE_FAILED_TRACES: "9",
    CLONE_AI_STORAGE_LOG_MAX_BYTES: "1024",
  });
  assert.deepEqual(policy, { checkpointRetentionDays: 3, checkpointMaxCount: 5, promptSnapshotMaxFiles: 7, failedTraceMaxFiles: 9, companionLogMaxBytes: 1024 });
});

test("checkpointMaxCount bounds even fresh checkpoints", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clone-ai-storage-count-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }));
  const now = new Date("2026-12-22T12:00:00.000Z");
  await writeCheckpoint(root, "older%2Fdraft%2Fattempt-1", "a", new Date(now.getTime() - 2 * DAY));
  await writeCheckpoint(root, "newer%2Fdraft%2Fattempt-1", "b", new Date(now.getTime() - 1 * DAY));
  const result = await governStorage(root, { now, policy: { checkpointRetentionDays: 7, checkpointMaxCount: 1 } });
  assert.deepEqual(result.removed.map((item) => item.name), ["checkpoints/older%2Fdraft%2Fattempt-1"]);
  await assert.rejects(stat(join(root, "checkpoints", "older%2Fdraft%2Fattempt-1.files")));
  assert.ok((await stat(join(root, "checkpoints", "newer%2Fdraft%2Fattempt-1.json"))).isFile());
});

test("the companion exposes authenticated storage report and sweep endpoints", async (t) => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "clone-ai-storage-api-"));
  const workspacePath = await mkdtemp(join(tmpdir(), "clone-ai-storage-api-ws-"));
  const now = new Date();
  await writeCheckpoint(dataDirectory, "run-dead%2Fdraft%2Fattempt-1", "payload", new Date(now.getTime() - 30 * DAY));
  const server = await startCompanionServer({ port: 0, dataDirectory, workspacePath });
  t.after(async () => {
    await server.close();
    await rm(dataDirectory, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
    await rm(workspacePath, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
  });
  const unauthorized = await fetch(`${server.url}/api/storage`);
  assert.equal(unauthorized.status, 401);
  const report = await fetch(`${server.url}/api/storage`, { headers: { authorization: `Bearer ${server.token}` } });
  assert.equal(report.status, 200);
  const body = await report.json() as { entries: Array<{ name: string; governed: boolean }>; totalBytes: number };
  assert.ok(body.totalBytes > 0);
  assert.ok(body.entries.some((entry) => entry.name === "checkpoints" && entry.governed));
  const sweep = await fetch(`${server.url}/api/storage/sweep`, {
    method: "POST",
    headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json" },
    body: JSON.stringify({ dryRun: true }),
  });
  assert.equal(sweep.status, 200);
  const result = await sweep.json() as { dryRun: boolean; removed: Array<{ name: string }> };
  assert.equal(result.dryRun, true);
  assert.ok(result.removed.some((item) => item.name === "checkpoints/run-dead%2Fdraft%2Fattempt-1"));
  assert.ok((await stat(join(dataDirectory, "checkpoints", "run-dead%2Fdraft%2Fattempt-1.json"))).isFile());
});

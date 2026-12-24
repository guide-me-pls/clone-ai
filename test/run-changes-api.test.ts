import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { startCompanionServer, type RunningCompanionServer } from "../src/companion-server.ts";
import { SqliteJournalStore } from "../src/core/sqlite-journal.ts";
import { NativeAgentWorker } from "../src/workers/native-agent-worker.ts";
import { fileTools } from "../src/workers/native-worker-factory.ts";
import { companionFetch } from "./helpers/companion-api.ts";

interface Changes {
  revision: number;
  files: Array<{ id: number; path: string; diff: string; state: string; conflict?: string; writes: number }>;
}

async function fixture(context: TestContext, status: "completed" | "failed" | "cancelled" = "completed") {
  const dataDirectory = await mkdtemp(join(tmpdir(), "clone-change-home-"));
  const workspacePath = await realpath(await mkdtemp(join(tmpdir(), "clone-change-ws-")));
  const settings = join(workspacePath, "settings.ts");
  const note = join(workspacePath, "notes.md");
  const created = join(workspacePath, "new.md");
  let server: RunningCompanionServer | undefined;
  context.after(async () => {
    await server?.close();
    await rm(dataDirectory, { recursive: true, force: true });
    await rm(workspacePath, { recursive: true, force: true });
  });
  await writeFile(settings, "theme=green\ntimeout=10\nfont=12\n");
  await writeFile(note, "owner's draft");
  const calls = [
    { name: "read_file", input: { path: "notes.md" } },
    { name: "edit_file", input: { path: "settings.ts", old_text: "timeout=10", new_text: "timeout=20" } },
    { name: "edit_file", input: { path: "settings.ts", old_text: "timeout=20", new_text: "timeout=30" } },
    { name: "write_file", input: { path: "new.md", content: "new artifact\n" } },
  ];
  const worker = new NativeAgentWorker({
    id: "worker", label: "Worker", dataDirectory, tools: fileTools().filter(tool => tool.name !== "run_tests"),
    createClient: () => ({
      async complete() {
        const call = calls.shift();
        return call ? { content: null, toolCalls: [{ id: "call-" + calls.length, name: call.name, arguments: JSON.stringify(call.input) }] }
          : { content: "Done", toolCalls: [] };
      },
    }),
  });
  const now = new Date().toISOString();
  const run = { id: "run-test", taskId: "task", status, createdAt: now, updatedAt: now };
  const task = { id: "task", triggerId: "trigger", title: "Change timeout", objective: "Change timeout", acceptanceCriteria: [], createdAt: now };
  const journal = new SqliteJournalStore(join(dataDirectory, "journal.sqlite3"));
  try {
    await journal.append({ type: "task.created", taskId: task.id, payload: task });
    await journal.append({ type: "run.created", runId: run.id, taskId: task.id, payload: run });
    await journal.append({ type: "run.status_changed", runId: run.id, taskId: task.id, payload: { status: "running" } });
    for await (const event of worker.execute({
      workspacePath, task, run: { ...run, status: "running" }, executor: { agentId: "worker", providerId: "worker" },
      step: { id: "work", title: "Change", instructions: "Change timeout", risk: "reversible_write", acceptanceCriteria: ["Change timeout"],
        scopes: [{ domain: "files", resource: workspacePath, access: "write" }] },
    })) {
      if (event.type === "failed") assert.fail(event.message);
      if (event.type === "evidence") await journal.append({ type: "evidence.recorded", runId: run.id, taskId: task.id, payload: {
        ...event.evidence, id: event.evidence.locator, stepId: "work", runId: run.id, createdAt: now,
      } });
    }
    await journal.append({ type: "run.status_changed", runId: run.id, taskId: task.id, payload: { status } });
  } finally {
    journal.close();
  }
  assert.match(await readFile(settings, "utf8"), /timeout=30/);
  const start = () => startCompanionServer({ port: 0, dataDirectory, workspacePath });
  server = await start();
  const request = (action?: string, body?: Record<string, unknown>) => companionFetch(server!.url, server!.token,
    "/api/runs/run-test/" + (action ?? "diff"), body === undefined ? {} : { method: "POST", body: JSON.stringify(body) });
  const read = async (): Promise<Changes> => {
    const response = await request();
    assert.equal(response.status, 200);
    const result = await response.json() as Changes;
    assert.deepEqual(result.files.map(file => file.path).sort(), ["new.md", "settings.ts"]);
    return result;
  };
  return { settings, note, created, request, read, restart: async () => { await server!.close(); server = await start(); } };
}

test("run diff stays fixed after later edits and restart, and undo/redo preserves unrelated lines", async context => {
  const task = await fixture(context);
  const original = await task.read();
  const file = original.files.find(item => item.path === "settings.ts")!;
  assert.equal(file.writes, 2);
  assert.match(file.diff, /-timeout=10/);
  assert.match(file.diff, /\+timeout=30/);
  assert.doesNotMatch(file.diff, /[+-]theme|timeout=20|[+-]font/);
  await writeFile(task.settings, "theme=red\ntimeout=30\nfont=16\n");
  await writeFile(task.note, "revised note");
  await task.restart();
  assert.equal((await task.read()).files.find(item => item.id === file.id)?.diff, file.diff);
  const undo = await task.request("undo", { revision: original.revision });
  assert.equal(undo.status, 200);
  assert.equal(await readFile(task.settings, "utf8"), "theme=red\ntimeout=10\nfont=16\n");
  await assert.rejects(readFile(task.created), { code: "ENOENT" });
  assert.equal(await readFile(task.note, "utf8"), "revised note");
  assert.equal((await task.request("undo", { revision: original.revision })).status, 409);
  const undone = await task.read();
  assert.ok(undone.files.every(item => item.state === "undone"));
  assert.equal((await task.request("redo", { revision: undone.revision })).status, 200);
  assert.equal(await readFile(task.settings, "utf8"), "theme=red\ntimeout=30\nfont=16\n");
  assert.equal(await readFile(task.created, "utf8"), "new artifact\n");
});

test("cancelled runs expose partial writes, preflight conflicts and allow undo on a selected file", async context => {
  const task = await fixture(context, "cancelled");
  await writeFile(task.created, "manually edited");
  const changes = await task.read();
  assert.ok(changes.files.find(item => item.path === "new.md")?.conflict);
  assert.equal((await task.request("undo", { revision: changes.revision })).status, 409);
  assert.match(await readFile(task.settings, "utf8"), /timeout=30/);
  const fileId = changes.files.find(item => item.path === "settings.ts")!.id;
  assert.equal((await task.request("undo", { revision: changes.revision, fileId })).status, 200);
  assert.match(await readFile(task.settings, "utf8"), /timeout=10/);
  assert.equal(await readFile(task.created, "utf8"), "manually edited");
});

test("failed runs block overlapping edits and reject client-supplied destinations", async context => {
  const task = await fixture(context, "failed");
  await writeFile(task.settings, "theme=green\ntimeout=45\nfont=12\n");
  const { revision } = await task.read();
  assert.equal((await task.request("undo", { revision, path: task.note })).status, 400);
  assert.equal((await task.request("undo", { revision, fileId: 999 })).status, 409);
  assert.equal((await task.request("undo", { revision })).status, 409);
  assert.match(await readFile(task.settings, "utf8"), /timeout=45/);
  assert.equal(await readFile(task.created, "utf8"), "new artifact\n");
});

test("reject-changes labels the run as owner-failed and undoes only non-conflicting files", async context => {
  const task = await fixture(context, "completed");
  await writeFile(task.settings, "theme=red\ntimeout=45\nfont=12\n");
  const response = await task.request("reject-changes", { note: "Wrong timeout value" });
  assert.equal(response.status, 200);
  const body = await response.json() as { labeled: boolean; undoneFiles: string[]; conflicts: Array<{ path: string; reason: string }>; diff: Changes };
  assert.equal(body.labeled, true);
  assert.deepEqual(body.undoneFiles, ["new.md"]);
  assert.ok(body.conflicts.some(item => item.path === "settings.ts"));
  assert.equal(await readFile(task.settings, "utf8"), "theme=red\ntimeout=45\nfont=12\n");
  await assert.rejects(readFile(task.created), { code: "ENOENT" });
});

test("undo merges non-overlapping owner edits on other lines", async context => {
  const task = await fixture(context, "completed");
  await writeFile(task.settings, "theme=red\ntimeout=30\nfont=12\n");
  const response = await task.request("reject-changes", { note: "Wrong timeout value" });
  assert.equal(response.status, 200);
  const body = await response.json() as { undoneFiles: string[]; conflicts: unknown[] };
  assert.deepEqual(body.undoneFiles.sort(), ["new.md", "settings.ts"]);
  assert.deepEqual(body.conflicts, []);
  assert.equal(await readFile(task.settings, "utf8"), "theme=red\ntimeout=10\nfont=12\n");
});


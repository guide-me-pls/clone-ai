import assert from "node:assert/strict";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { startCompanionServer, type RunningCompanionServer } from "../src/companion-server.ts";
import { createJournalStore } from "../src/core/sqlite-journal.ts";
import { companionFetch } from "./helpers/companion-api.ts";

async function companion(t: TestContext): Promise<{ url: string; token: string; dataDirectory: string; workspacePath: string }> {
  const dataDirectory = await mkdtemp(join(tmpdir(), "clone-ai-workbench-"));
  const workspacePath = await mkdtemp(join(tmpdir(), "clone-ai-workbench-ws-"));
  let server: RunningCompanionServer | undefined;
  t.after(async () => {
    await server?.close();
    await rm(dataDirectory, { recursive: true, force: true });
    await rm(workspacePath, { recursive: true, force: true });
  });
  server = await startCompanionServer({ port: 0, dataDirectory, workspacePath });
  return { url: server.url, token: server.token, dataDirectory, workspacePath };
}

async function seed(dataDirectory: string, workspacePath: string): Promise<void> {
  const journal = createJournalStore(dataDirectory);
  const createdAt = "2026-12-22T00:00:00.000Z";
  await journal.append({
    type: "task.created",
    taskId: "task-1",
    payload: {
      id: "task-1",
      triggerId: "trigger-1",
      title: "Write summary",
      objective: "Write a summary file.",
      acceptanceCriteria: ["summary.md exists"],
      createdAt,
    },
  });
  await journal.append({
    type: "run.created",
    taskId: "task-1",
    runId: "run-1",
    payload: {
      id: "run-1",
      taskId: "task-1",
      status: "completed",
      createdAt,
      updatedAt: "2026-12-22T00:00:01.000Z",
    },
  });
  await journal.append({
    type: "plan.created",
    taskId: "task-1",
    runId: "run-1",
    payload: {
      id: "plan-1",
      runId: "run-1",
      summary: "Write summary",
      steps: [{
        id: "step-1",
        title: "Write summary",
        instructions: "Write summary.md.",
        risk: "write",
        acceptanceCriteria: ["summary.md exists"],
        scopes: [{ domain: "files", resource: workspacePath, access: "write" }],
      }],
      createdAt,
    },
  });
  await journal.append({
    type: "evidence.recorded",
    taskId: "task-1",
    runId: "run-1",
    payload: {
      id: "evidence-1",
      runId: "run-1",
      stepId: "step-1",
      kind: "artifact",
      summary: "Wrote summary.md",
      locator: "summary.md",
      createdAt: "2026-12-22T00:00:01.000Z",
    },
  });
  (journal as { close?: () => void }).close?.();
}

test("the workbench API is authenticated and returns deliverables, starters and health", async (t) => {
  const { url, token, dataDirectory, workspacePath } = await companion(t);
  await writeFile(join(workspacePath, "summary.md"), "# Summary\n", "utf8");
  await seed(dataDirectory, workspacePath);

  const unauthenticated = await fetch(`${url}/api/workbench`);
  assert.equal(unauthenticated.status, 401);

  const response = await companionFetch(url, token, "/api/workbench");
  assert.equal(response.status, 200);
  const body = await response.json() as {
    deliverables: { total: number; items: Array<{ id: string; path: string; kind: string }> };
    starters: Array<{ id: string; available: boolean }>;
    health: { view: { status: string; metrics: unknown[] } };
  };
  assert.equal(body.deliverables.total, 1);
  assert.equal(body.deliverables.items[0]?.path, "summary.md");
  assert.equal(body.deliverables.items[0]?.kind, "document");
  assert.ok(body.starters.length >= 6);
  assert.equal(typeof body.health.view.status, "string");
  assert.ok(body.health.view.metrics.length > 0);

  const preview = await companionFetch(url, token, "/api/workbench/deliverables/evidence-1/preview");
  assert.equal(preview.status, 200);
  const previewBody = await preview.json() as { text?: string; absolutePath: string };
  assert.equal(previewBody.text, "# Summary\n");
  assert.ok(previewBody.absolutePath.endsWith("summary.md"));

  const missing = await companionFetch(url, token, "/api/workbench/deliverables/missing/preview");
  assert.equal(missing.status, 404);
  const malformed = await companionFetch(url, token, "/api/workbench/deliverables/%E0%A4%A/preview");
  assert.equal(malformed.status, 400);
});

test("the workbench API filters by query and kind", async (t) => {
  const { url, token, dataDirectory, workspacePath } = await companion(t);
  await writeFile(join(workspacePath, "summary.md"), "# Summary\n", "utf8");
  await writeFile(join(workspacePath, "chart.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  await seed(dataDirectory, workspacePath);

  const filtered = await companionFetch(url, token, "/api/workbench?q=summary&kind=document");
  assert.equal(filtered.status, 200);
  const body = await filtered.json() as { deliverables: { total: number; items: Array<{ path: string }> } };
  assert.equal(body.deliverables.total, 1);
  assert.equal(body.deliverables.items[0]?.path, "summary.md");

  const image = await companionFetch(url, token, "/api/workbench?kind=image");
  const imageBody = await image.json() as { deliverables: { total: number } };
  assert.equal(imageBody.deliverables.total, 0);
});

test("a symlink escape is not listed as a deliverable", async (t) => {
  const { url, token, dataDirectory, workspacePath } = await companion(t);
  const outside = await mkdtemp(join(tmpdir(), "clone-ai-workbench-outside-"));
  t.after(async () => rm(outside, { recursive: true, force: true }));
  await writeFile(join(outside, "secret.txt"), "secret", "utf8");
  await symlink(join(outside, "secret.txt"), join(workspacePath, "link.txt"));
  await seed(dataDirectory, workspacePath);

  const response = await companionFetch(url, token, "/api/workbench");
  const body = await response.json() as { deliverables: { items: Array<{ path: string }> } };
  assert.equal(body.deliverables.items.some((item) => item.path === "link.txt"), false);
});

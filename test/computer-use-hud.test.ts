import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { startCompanionServer, type RunningCompanionServer } from "../src/companion-server.ts";
import { SqliteJournalStore } from "../src/core/sqlite-journal.ts";
import { companionFetch } from "./helpers/companion-api.ts";

test("the dashboard exposes the last computer-use tool for the live desktop HUD", async (t) => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "clone-ai-hud-"));
  const workspacePath = await mkdtemp(join(tmpdir(), "clone-ai-hud-ws-"));
  let server: RunningCompanionServer | undefined;
  t.after(async () => {
    await server?.close();
    await rm(dataDirectory, { recursive: true, force: true });
    await rm(workspacePath, { recursive: true, force: true });
  });
  const journal = new SqliteJournalStore(join(dataDirectory, "journal.sqlite3"));
  try {
    await journal.append({ type: "trigger.received", payload: { id: "trigger-hud", kind: "query", summary: "查看当前窗口", payload: { source: "desktop-client" } } });
    await journal.append({ type: "task.created", taskId: "task-hud", payload: { id: "task-hud", triggerId: "trigger-hud", title: "查看当前窗口", objective: "查看当前窗口", acceptanceCriteria: [], createdAt: new Date().toISOString() } });
    await journal.append({ type: "run.created", taskId: "task-hud", runId: "run-hud", payload: { id: "run-hud", taskId: "task-hud", status: "running", activeStepId: "step-hud", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } });
    await journal.append({ type: "agent.tool_started", taskId: "task-hud", runId: "run-hud", payload: { stepId: "step-hud", workOrderId: "deliver", type: "tool_started", toolCallId: "call-1", tool: "computer-use.click", inputSummary: "{\"x\":0.4,\"y\":0.6}" } });
  } finally {
    journal.close();
  }
  server = await startCompanionServer({ port: 0, dataDirectory, workspacePath });
  const response = await companionFetch(server.url, server.token, "/api/dashboard");
  assert.equal(response.status, 200);
  const dashboard = await response.json() as { active: Array<{ runId: string; currentTool?: string }>; };
  assert.equal(dashboard.active[0]?.runId, "run-hud");
  assert.equal(dashboard.active[0]?.currentTool, "computer-use.click");
  const page = await fetch(`${server.url}/`);
  assert.match(await page.text(), /id="computer-use-hud"/);
});

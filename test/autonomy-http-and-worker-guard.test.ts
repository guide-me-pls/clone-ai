/**
 * Contract: autonomy HTTP endpoints and proxy integration, and the worker has
 * no budget circuit breaker that could block a model call.
 * 契约：自治开关 API、守护进程代理集成，以及 Worker 不再有预算熔断会拦截模型调用。
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { startDesktopSidecarServer } from "../src/desktop/sidecar-server.ts";
import { AutonomyController, loadAutonomyConfig, saveAutonomyConfig, DEFAULT_AUTONOMY_CONFIG } from "../src/autonomy/autonomy-controller.ts";
import { NativeAgentWorker } from "../src/workers/native-agent-worker.ts";
import type { AgentModelRequest } from "../src/agent/loop.ts";

test("desktop sidecar server serves /api/autonomy with bearer auth, persists toggles, and rejects removed budget fields", async (t) => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "clone-sidecar-autonomy-"));
  t.after(() => rm(dataDirectory, { recursive: true, force: true }));
  const server = await startDesktopSidecarServer({
    dataDirectory,
    port: 0,
    clientPath: join(process.cwd(), "apps", "desktop", "ui", "index.html"),
  });
  t.after(() => server.close());

  const unauthorized = await fetch(`${server.url}/api/autonomy`);
  assert.equal(unauthorized.status, 401);

  const auth = { authorization: `Bearer ${server.token}`, "content-type": "application/json" };
  const statusRes = await fetch(`${server.url}/api/autonomy`, { headers: auth });
  assert.equal(statusRes.status, 200);
  const initial = await statusRes.json() as { enabled: boolean; config: Record<string, unknown>; budget?: unknown };
  assert.equal(initial.enabled, false);
  assert.equal("budget" in initial, false, "the status has no budget block anymore");
  for (const field of ["maxTokensPerWindow", "maxCostUsdPerWindow", "maxRunsPerWindow", "windowHours"]) {
    assert.equal(field in initial.config, false, `${field} is gone from the autonomy config`);
  }

  const patchRes = await fetch(`${server.url}/api/autonomy`, {
    method: "PATCH",
    headers: auth,
    body: JSON.stringify({ enabled: true, autoAcceptReview: false }),
  });
  assert.equal(patchRes.status, 200, await patchRes.clone().text());
  const patched = await patchRes.json() as { enabled: boolean; config: { autoAcceptReview: boolean } };
  assert.equal(patched.enabled, true);
  assert.equal(patched.config.autoAcceptReview, false);

  for (const removed of [{ maxCostUsdPerWindow: 2.5 }, { maxTokensPerWindow: 123_456 }, { maxRunsPerWindow: 10 }, { windowHours: 24 }]) {
    const res = await fetch(`${server.url}/api/autonomy`, {
      method: "PATCH", headers: auth, body: JSON.stringify(removed),
    });
    assert.equal(res.status, 400, `removed budget field ${Object.keys(removed)[0]} must be rejected`);
  }

  const reset = await fetch(`${server.url}/api/autonomy/reset-window`, { method: "POST", headers: auth });
  assert.equal(reset.status, 405, "the reset-window route is gone");

  const health = await fetch(`${server.url}/api/health`);
  assert.equal(health.status, 200);
  const dash = await fetch(`${server.url}/api/dashboard`, { headers: auth });
  assert.equal(dash.status, 200);

  const html = await (await fetch(`${server.url}/`)).text();
  assert.ok(html.includes("window.CLONE_AI_TOKEN="));
  assert.ok(html.includes("autonomy-banner"));
  assert.equal(html.includes("autonomy-input-cost"), false);
  assert.equal(html.includes("autonomy-input-tokens"), false);

  const off = await fetch(`${server.url}/api/autonomy/disable`, { method: "POST", headers: auth });
  assert.equal(off.status, 200);
  assert.equal((await off.json() as { enabled: boolean }).enabled, false);
});

test("worker model calls are never blocked by autonomy state, even with a legacy tripped budget file", async (t) => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "clone-worker-breaker-"));
  const workspace = await mkdtemp(join(tmpdir(), "clone-worker-breaker-ws-"));
  t.after(async () => {
    await rm(dataDirectory, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
  });

  await saveAutonomyConfig(dataDirectory, { ...DEFAULT_AUTONOMY_CONFIG, enabled: true });
  // A legacy autonomy.json from the removed circuit breaker: tripped true, tiny old cost cap, huge action count.
  // 已移除断路器留下的旧 autonomy.json：tripped=true、极小的旧费用上限、极大动作次数。
  const statePath = join(dataDirectory, "autonomy.json");
  const state = JSON.parse(await readFile(statePath, "utf8")) as Record<string, unknown>;
  await writeFile(statePath, JSON.stringify({
    ...state,
    tripped: true,
    autoDisabledReason: "Token 用量达到预算上限（旧）",
    maxCostUsdPerWindow: 0.001,
    maxRunsPerWindow: 1,
    windowHours: 24,
    actionsThisWindow: 999,
  }), "utf8");

  let modelCalls = 0;
  const worker = new NativeAgentWorker({
    id: "w",
    label: "w",
    dataDirectory,
    tools: [],
    createClient: () => ({
      async complete(_req: AgentModelRequest) {
        modelCalls += 1;
        return { content: "finished", toolCalls: [] };
      },
    }),
  });

  const now = new Date().toISOString();
  const events: string[] = [];
  for await (const ev of worker.execute({
    run: { id: "run-budget-trip", taskId: "t-b", triggerId: "tr-b", title: "t", status: "running", createdAt: now, updatedAt: now } as never,
    task: { id: "t-b", triggerId: "tr-b", title: "t", objective: "unattended task", acceptanceCriteria: [], createdAt: now } as never,
    step: { id: "s1", title: "s", instructions: "do work", risk: "read_only", acceptanceCriteria: [] },
    executor: { agentId: "w", providerId: "native" },
    workspacePath: workspace,
    autonomyUnattended: true,
  } as never)) {
    events.push(ev.type === "failed" ? `failed:${ev.message}` : ev.type);
  }
  assert.equal(modelCalls, 1, `legacy tripped state must not block the model call; events=${events.join(",")}`);
  assert.equal(events.some((e) => e.startsWith("failed:")), false, `worker must finish, got ${events.join(",")}`);
  assert.ok(events.includes("completed"), `expected a completed event, got ${events.join(",")}`);
});

void AutonomyController;
void loadAutonomyConfig;

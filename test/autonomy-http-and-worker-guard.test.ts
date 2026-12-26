/**
 * Contract: autonomy HTTP endpoints, proxy integration and in-worker budget circuit breaker.
 * 契约：自治开关 API、守护进程代理集成与 Worker 内环预算熔断。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { startDesktopSidecarServer } from "../src/desktop/sidecar-server.ts";
import { AutonomyController, loadAutonomyConfig, saveAutonomyConfig, DEFAULT_AUTONOMY_CONFIG } from "../src/autonomy/autonomy-controller.ts";
import { LiveUsageMeter } from "../src/autonomy/live-meter.ts";
import { NativeAgentWorker } from "../src/workers/native-agent-worker.ts";
import type { AgentModelRequest } from "../src/agent/loop.ts";

test("desktop sidecar server serves /api/autonomy with bearer auth, persists toggles, and forwards /api/health to inner server", async (t) => {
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
  const initial = await statusRes.json() as { enabled: boolean; budget: { tripped: boolean; maxTokens: number } };
  assert.equal(initial.enabled, false);
  assert.ok(initial.budget.maxTokens > 0);

  const patchRes = await fetch(`${server.url}/api/autonomy`, {
    method: "PATCH",
    headers: auth,
    body: JSON.stringify({ enabled: true, maxTokensPerWindow: 123_456, maxCostUsdPerWindow: 2.5, autoAcceptReview: false }),
  });
  assert.equal(patchRes.status, 200, await patchRes.clone().text());
  const patched = await patchRes.json() as { enabled: boolean; budget: { maxTokens: number; maxCostUsd: number } };
  assert.equal(patched.enabled, true);
  assert.equal(patched.budget.maxTokens, 123_456);
  assert.equal(patched.budget.maxCostUsd, 2.5);

  const bad = await fetch(`${server.url}/api/autonomy`, {
    method: "PATCH", headers: auth, body: JSON.stringify({ maxTokensPerWindow: -5 }),
  });
  assert.equal(bad.status, 400);

  const health = await fetch(`${server.url}/api/health`);
  assert.equal(health.status, 200);
  const dash = await fetch(`${server.url}/api/dashboard`, { headers: auth });
  assert.equal(dash.status, 200);

  const html = await (await fetch(`${server.url}/`)).text();
  assert.ok(html.includes("window.CLONE_AI_TOKEN="));
  assert.ok(html.includes("autonomy-banner"));

  const off = await fetch(`${server.url}/api/autonomy/disable`, { method: "POST", headers: auth });
  assert.equal(off.status, 200);
  assert.equal((await off.json() as { enabled: boolean }).enabled, false);
});

test("Worker model client refuses to make further model calls when the global autonomy budget circuit breaker is tripped", async (t) => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "clone-worker-breaker-"));
  const workspace = await mkdtemp(join(tmpdir(), "clone-worker-breaker-ws-"));
  t.after(async () => {
    await rm(dataDirectory, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
  });

  await saveAutonomyConfig(dataDirectory, { ...DEFAULT_AUTONOMY_CONFIG, enabled: true, maxTokensPerWindow: 10_000 });
  const meter = new LiveUsageMeter(dataDirectory);
  await meter.recordWorkerCall({
    callKey: "prior:r1", modelId: "m", inputTokens: 20_000, outputTokens: 0,
    atMs: Date.now(), windowMs: 24 * 3600_000, pricing: {},
  });

  let modelCalls = 0;
  const worker = new NativeAgentWorker({
    id: "w",
    label: "w",
    dataDirectory,
    tools: [],
    createClient: () => ({
      async complete(_req: AgentModelRequest) {
        modelCalls += 1;
        return { content: "should not be reached", toolCalls: [] };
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
  assert.equal(modelCalls, 0, `circuit breaker must block model call before provider invocation, modelCalls=${modelCalls}; events=${events.join(",")}`);
  assert.ok(events.some((e) => e.startsWith("failed:") && /budget|预算|autonomy/i.test(e)), `expected budget failure event, got ${events.join(",")}`);
});

void AutonomyController;
void loadAutonomyConfig;

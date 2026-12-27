import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import {
  AutonomyController,
  DEFAULT_AUTONOMY_CONFIG,
  saveAutonomyConfig,
  selectSafeOpportunityCard,
} from "../../src/autonomy/autonomy-controller.ts";
import { LiveUsageMeter } from "../../src/autonomy/live-meter.ts";
import { startCompanionServer, type RunningCompanionServer } from "../../src/companion-server.ts";
import { createJournalStore } from "../../src/core/sqlite-journal.ts";
import type { OpportunityCard } from "../../src/opportunity/opportunity.ts";
import { companionFetch } from "../helpers/companion-api.ts";
import { pinEnv } from "../helpers/pinned-env.ts";

const PRICING = { m: { inputPerToken: 0.000002, outputPerToken: 0.00001, cachedInputPerToken: 0.000002 } };

function opportunity(overrides: Partial<OpportunityCard> = {}): OpportunityCard {
  return {
    id: "opp-commit-1-deadline-2026-12-27",
    title: "承诺即将到期：每周五写周报",
    source: "deadline",
    whyNow: "距离到期还有约 12 小时（24 小时窗口内）。",
    observedBasis: [],
    proposedResult: "为「每周五写周报」准备执行方案或提醒所有者确认。",
    expectedValue: "high",
    confidence: "high",
    risk: "read_only",
    requiredAuthority: "prepare_auto",
    status: "proposed",
    createdAt: "2026-12-26T00:00:00.000Z",
    ...overrides,
  };
}

async function tempDir(t: TestContext, prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function stubFetch(cards: OpportunityCard[], acceptCalls: Array<{ id: string; authorization: string | null }>): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const json = (status: number, body: unknown): Response =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (url.pathname === "/api/dashboard") return json(200, { approvals: [], reviews: [], sessions: [] });
    if (url.pathname === "/api/opportunities" && method === "GET") return json(200, { opportunities: cards });
    const match = url.pathname.match(/^\/api\/opportunities\/([^/]+)\/accept$/);
    if (match?.[1] !== undefined && method === "POST") {
      const id = decodeURIComponent(match[1]);
      acceptCalls.push({ id, authorization: headers.get("authorization") });
      return json(200, { decided: id, runId: `run-auto-${acceptCalls.length}` });
    }
    return json(404, { error: "not found" });
  }) as typeof fetch;
}

test("safe opportunity selection accepts only proposed local read-only prepare_auto cards", () => {
  assert.equal(DEFAULT_AUTONOMY_CONFIG.enabled, false, "master switch stays off by default");
  assert.equal(DEFAULT_AUTONOMY_CONFIG.autoAcceptOpportunities, true);
  const safe = opportunity({ id: "opp-safe" });
  assert.equal(selectSafeOpportunityCard([safe])?.id, "opp-safe");
  assert.equal(selectSafeOpportunityCard([safe], new Set(["opp-safe"])), undefined);

  const rejected = [
    opportunity({ id: "opp-owner", requiredAuthority: "owner_approval" }),
    opportunity({ id: "opp-write", risk: "reversible_write", requiredAuthority: "prepare_auto" }),
    opportunity({ id: "opp-external", risk: "external_side_effect", requiredAuthority: "prepare_auto" }),
    opportunity({ id: "opp-failed", source: "failed_task" }),
    opportunity({ id: "opp-accepted", status: "accepted" }),
    opportunity({ id: "opp-title", title: "承诺即将到期：提交季度报告" }),
    opportunity({ id: "opp-why", whyNow: "需要发送给外部联系人。" }),
    opportunity({ id: "opp-result", proposedResult: "在本地起草并上传到共享盘。" }),
    opportunity({ id: "opp-english", title: "Delete stale draft files" }),
    opportunity({ id: "opp-irreversible", title: "不可逆归档处理" }),
  ];
  assert.equal(selectSafeOpportunityCard(rejected), undefined);
  assert.equal(selectSafeOpportunityCard([null, {}, ...rejected, safe])?.id, "opp-safe");
});

test("unattended tick auto-accepts at most one safe opportunity per tick, counts it, and never repeats", async (t) => {
  const dir = await tempDir(t, "clone-autonomy-opp-");
  await saveAutonomyConfig(dir, {
    ...DEFAULT_AUTONOMY_CONFIG,
    enabled: true,
    autoAcceptOpportunities: true,
    maxTokensPerWindow: 5_000_000,
    maxCostUsdPerWindow: 5,
    maxRunsPerWindow: 50,
  });
  const safeA = opportunity({ id: "opp-safe-a" });
  const safeB = opportunity({ id: "opp-safe-b", title: "目标可能被搁置：整理本周笔记", source: "neglected_goal", whyNow: "该目标已活跃但近期没有任何推进。" });
  // The stub keeps returning accepted cards to prove the controller never
  // re-accepts a card even when a list response is stale.
  // 桩服务器在被接受后仍返回同一张卡，用来证明即使列表响应过期也不会重复领取。
  const cards = [
    opportunity({ id: "opp-owner-first", requiredAuthority: "owner_approval" }),
    opportunity({ id: "opp-risky-first", title: "承诺即将到期：提交季度报告" }),
    safeA,
    safeB,
  ];
  const acceptCalls: Array<{ id: string; authorization: string | null }> = [];
  const controller = new AutonomyController({
    dataDirectory: dir,
    apiBaseUrl: () => "http://127.0.0.1:9",
    apiToken: "secret-token",
    pricingTable: PRICING,
    fetchImpl: stubFetch(cards, acceptCalls),
  });
  await controller.start({ runTimer: false });
  t.after(() => controller.stop());
  const nowMs = Date.now();

  const first = await controller.tick(nowMs);
  assert.deepEqual(acceptCalls.map((call) => call.id), ["opp-safe-a"], "one accept per tick, safe card only");
  assert.equal(acceptCalls[0]?.authorization, "Bearer secret-token");
  assert.equal(first.stats.opportunitiesAuto, 1);
  assert.equal(first.budget.usedRuns, 1);
  assert.ok(first.recentActions.some((action) => action.kind === "auto-accept-opportunity" && action.detail.includes("opp-safe-a")));

  const second = await controller.tick(nowMs);
  assert.deepEqual(acceptCalls.map((call) => call.id), ["opp-safe-a", "opp-safe-b"], "next tick moves to the next safe card");
  assert.equal(second.stats.opportunitiesAuto, 2);
  assert.equal(second.budget.usedRuns, 2);

  const third = await controller.tick(nowMs);
  assert.equal(acceptCalls.length, 2, "already accepted cards are never accepted again");
  assert.equal(third.stats.opportunitiesAuto, 2);
  assert.equal(third.budget.usedRuns, 2);

  const persisted = JSON.parse(await readFile(join(dir, "autonomy.json"), "utf8")) as {
    autoAcceptedOpportunityIds?: string[];
    autoApprovedRunIds?: string[];
    actionsThisWindow?: number;
  };
  assert.deepEqual(persisted.autoAcceptedOpportunityIds, ["opp-safe-a", "opp-safe-b"]);
  assert.deepEqual(persisted.autoApprovedRunIds, ["run-auto-1", "run-auto-2"]);
  assert.equal(persisted.actionsThisWindow, 2);
});

test("unattended tick does not accept opportunities when disabled, opted out, warning, or tripped", async (t) => {
  const cards = [opportunity()];

  for (const scenario of [
    { name: "disabled", config: { enabled: false, autoAcceptOpportunities: true }, usageTokens: 0 },
    { name: "opted-out", config: { enabled: true, autoAcceptOpportunities: false }, usageTokens: 0 },
    { name: "warning", config: { enabled: true, autoAcceptOpportunities: true }, usageTokens: 85_000 },
    { name: "tripped", config: { enabled: true, autoAcceptOpportunities: true }, usageTokens: 150_000 },
  ] as const) {
    const dir = await tempDir(t, `clone-autonomy-opp-${scenario.name}-`);
    await saveAutonomyConfig(dir, {
      ...DEFAULT_AUTONOMY_CONFIG,
      ...scenario.config,
      maxTokensPerWindow: 100_000,
      maxCostUsdPerWindow: 1_000,
      maxRunsPerWindow: 100,
    });
    const acceptCalls: Array<{ id: string; authorization: string | null }> = [];
    const controller = new AutonomyController({
      dataDirectory: dir,
      apiBaseUrl: () => "http://127.0.0.1:9",
      apiToken: "secret-token",
      pricingTable: PRICING,
      fetchImpl: stubFetch(cards, acceptCalls),
    });
    await controller.start({ runTimer: false });
    t.after(() => controller.stop());
    const nowMs = Date.now();
    if (scenario.usageTokens > 0) {
      await new LiveUsageMeter(dir).recordWorkerCall({
        callKey: `s:${scenario.name}`,
        modelId: "m",
        inputTokens: scenario.usageTokens,
        outputTokens: 0,
        atMs: nowMs,
        windowMs: 24 * 3_600_000,
        pricing: PRICING,
      });
    }
    const status = await controller.tick(nowMs);
    assert.equal(acceptCalls.length, 0, `${scenario.name}: must not accept opportunities`);
    assert.equal(status.stats.opportunitiesAuto, 0, `${scenario.name}: counter unchanged`);
    assert.equal(status.budget.usedRuns, 0, `${scenario.name}: action count unchanged`);
    if (scenario.name === "warning") assert.equal(status.budget.warning, true);
    if (scenario.name === "tripped") assert.equal(status.budget.tripped, true);
  }
});

test("below-warning budget still accepts a safe opportunity", async (t) => {
  const dir = await tempDir(t, "clone-autonomy-opp-below-");
  await saveAutonomyConfig(dir, {
    ...DEFAULT_AUTONOMY_CONFIG,
    enabled: true,
    maxTokensPerWindow: 100_000,
    maxCostUsdPerWindow: 1_000,
    maxRunsPerWindow: 100,
  });
  const acceptCalls: Array<{ id: string; authorization: string | null }> = [];
  const controller = new AutonomyController({
    dataDirectory: dir,
    apiBaseUrl: () => "http://127.0.0.1:9",
    apiToken: "secret-token",
    pricingTable: PRICING,
    fetchImpl: stubFetch([opportunity()], acceptCalls),
  });
  await controller.start({ runTimer: false });
  t.after(() => controller.stop());
  const nowMs = Date.now();
  await new LiveUsageMeter(dir).recordWorkerCall({
    callKey: "s:below",
    modelId: "m",
    inputTokens: 70_000,
    outputTokens: 0,
    atMs: nowMs,
    windowMs: 24 * 3_600_000,
    pricing: PRICING,
  });
  const status = await controller.tick(nowMs);
  assert.ok(status.budget.usedTokens >= 70_000, `meter usage must be counted, got ${status.budget.usedTokens}`);
  assert.equal(status.budget.warning, false);
  assert.deepEqual(acceptCalls.map((call) => call.id), ["opp-commit-1-deadline-2026-12-27"]);
  assert.equal(status.stats.opportunitiesAuto, 1);
});

test("autonomy controller accepts a real proposed opportunity through the companion API and resolves it", async (t) => {
  const dataDirectory = await tempDir(t, "clone-autonomy-opp-real-");
  const workspacePath = await tempDir(t, "clone-autonomy-opp-real-ws-");
  const home = await tempDir(t, "clone-autonomy-opp-real-home-");
  pinEnv(t, { HOME: home, USERPROFILE: home, CLONE_HOME: undefined, CLONE_AI_HOME: undefined, CLONE_AI_DATA_DIR: undefined });
  const card = opportunity({ id: "opp-real-safe" });
  const journal = createJournalStore(dataDirectory);
  try {
    await journal.append({ type: "opportunity.proposed", payload: card });
  } finally {
    (journal as { close?: () => void }).close?.();
  }
  await saveAutonomyConfig(dataDirectory, {
    ...DEFAULT_AUTONOMY_CONFIG,
    enabled: true,
    autoAcceptOpportunities: true,
    maxTokensPerWindow: 5_000_000,
    maxCostUsdPerWindow: 5,
    maxRunsPerWindow: 50,
  });
  let server: RunningCompanionServer | undefined;
  t.after(async () => {
    await server?.close();
  });
  server = await startCompanionServer({ port: 0, dataDirectory, workspacePath });

  const controller = new AutonomyController({
    dataDirectory,
    apiBaseUrl: () => server!.url,
    apiToken: server!.token,
    pricingTable: PRICING,
  });
  await controller.start({ runTimer: false });
  t.after(() => controller.stop());

  const before = await companionFetch(server.url, server.token, "/api/opportunities");
  const beforeBody = await before.json() as { opportunities: OpportunityCard[] };
  assert.ok(beforeBody.opportunities.some((item) => item.id === "opp-real-safe"), "card is proposed before the tick");

  const status = await controller.tick(Date.now());
  assert.equal(status.stats.opportunitiesAuto, 1);

  const after = await companionFetch(server.url, server.token, "/api/opportunities");
  const afterBody = await after.json() as { opportunities: OpportunityCard[] };
  assert.equal(afterBody.opportunities.some((item) => item.id === "opp-real-safe"), false, "accepted card is resolved");

  const persisted = JSON.parse(await readFile(join(dataDirectory, "autonomy.json"), "utf8")) as {
    autoAcceptedOpportunityIds?: string[];
    autoApprovedRunIds?: string[];
  };
  assert.ok(persisted.autoAcceptedOpportunityIds?.includes("opp-real-safe"));
  assert.equal(persisted.autoApprovedRunIds?.length, 1);
  const runId = persisted.autoApprovedRunIds?.[0] as string;
  const dashboard = await companionFetch(server.url, server.token, "/api/dashboard");
  const dash = await dashboard.json() as { sessions: Array<{ id: string }> };
  assert.ok(dash.sessions.some((session) => session.id === runId), "accepted opportunity produced a run");
});

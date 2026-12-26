/**
 * Contract: unattended autonomy is off by default and trips itself off on budget.
 * 契约：无人值守默认关闭，超出 Token / 费用 / 次数预算时自动关闭并拦截模型调用。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  DEFAULT_AUTONOMY_CONFIG,
  AutonomyController,
  loadAutonomyConfig,
  saveAutonomyConfig,
} from "../src/autonomy/autonomy-controller.ts";
import { estimateTokenCostUsd, normalizePricingTable } from "../src/autonomy/pricing.ts";
import { LiveUsageMeter } from "../src/autonomy/live-meter.ts";

test("unattended autonomy defaults to OFF and high-cost background features default to OFF", () => {
  assert.equal(DEFAULT_AUTONOMY_CONFIG.enabled, false);
  assert.equal(DEFAULT_AUTONOMY_CONFIG.autoApproveReversible, true);
  assert.equal(DEFAULT_AUTONOMY_CONFIG.autoAcceptReview, false);
  assert.equal(DEFAULT_AUTONOMY_CONFIG.autoRepairFailures, false);
  assert.equal(DEFAULT_AUTONOMY_CONFIG.adaptiveEscalation, true);
  assert.ok(DEFAULT_AUTONOMY_CONFIG.maxTokensPerWindow > 0);
  assert.ok(DEFAULT_AUTONOMY_CONFIG.maxCostUsdPerWindow > 0);
});

test("cost estimation uses gateway per-token pricing and conservative fallback when pricing is absent", () => {
  const table = normalizePricingTable([
    { id: "m1", pricing: { prompt: "0.000002", completion: "0.00001", input_cache_read: "0.0000002" } },
    { id: "m-no-price" },
  ]);
  const cost1 = estimateTokenCostUsd("m1", { inputTokens: 1_000_000, outputTokens: 100_000, cachedInputTokens: 200_000 }, table);
  assert.ok(Math.abs(cost1 - 2.64) < 1e-9, `expected 2.64, got ${cost1}`);
  const fallbackCost = estimateTokenCostUsd("m-no-price", { inputTokens: 1_000_000, outputTokens: 100_000 }, table);
  assert.ok(fallbackCost > 0.5, "fallback price must not treat unknown model as free");
});

test("live usage meter accumulates worker model calls in real time without double counting and persists across instances", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "clone-meter-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const meter = new LiveUsageMeter(dir);
  const now = Date.now();
  await meter.recordWorkerCall({ callKey: "s1:r1", modelId: "m1", inputTokens: 10_000, outputTokens: 2_000, atMs: now, windowMs: 24 * 3600_000, pricing: {} });
  await meter.recordWorkerCall({ callKey: "s1:r1", modelId: "m1", inputTokens: 10_000, outputTokens: 2_000, atMs: now, windowMs: 24 * 3600_000, pricing: {} });
  await meter.recordWorkerCall({ callKey: "s1:r2", modelId: "m1", inputTokens: 5_000, outputTokens: 1_000, atMs: now, windowMs: 24 * 3600_000, pricing: {} });

  const meter2 = new LiveUsageMeter(dir);
  const summary = await meter2.snapshot(now, 24 * 3600_000, {});
  assert.equal(summary.workerTokens, 18_000, `expected 18k tokens without duplicate r1, got ${summary.workerTokens}`);
  assert.equal(summary.modelCalls, 2);
});

test("AutonomyController auto-trips OFF when token budget is exceeded, records reason, and blocks further model calls", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "clone-autonomy-trip-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cfg = {
    ...DEFAULT_AUTONOMY_CONFIG,
    enabled: true,
    maxTokensPerWindow: 50_000,
    maxCostUsdPerWindow: 10,
    maxRunsPerWindow: 100,
  };
  await saveAutonomyConfig(dir, cfg);
  const cancelledRuns: string[] = [];
  const controller = new AutonomyController({
    dataDirectory: dir,
    cancelRun: async (runId) => { cancelledRuns.push(runId); },
    listActiveUnattendedRuns: async () => ["auto-run-1", "auto-run-2"],
    pricingTable: {},
  });
  await controller.start({ runTimer: false });
  t.after(() => controller.stop());

  const initial = await controller.status();
  assert.equal(initial.enabled, true);

  const meter = new LiveUsageMeter(dir);
  await meter.recordWorkerCall({
    callKey: "w-session:r60",
    modelId: "m1",
    inputTokens: 55_000,
    outputTokens: 5_000,
    atMs: Date.now(),
    windowMs: 24 * 3600_000,
    pricing: {},
  });

  const after = await controller.tick(Date.now());
  assert.equal(after.enabled, false);
  assert.equal(after.budget.tripped, true);
  assert.ok(after.budget.autoDisabledReason !== undefined && /token|预算|budget/i.test(after.budget.autoDisabledReason));
  assert.ok(cancelledRuns.includes("auto-run-1") && cancelledRuns.includes("auto-run-2"));

  const persisted = await loadAutonomyConfig(dir);
  assert.equal(persisted.enabled, false);
  assert.equal(controller.modelCallBlockReason("unattended") !== undefined, true);

  const reenabled = await controller.setConfig({ enabled: true });
  assert.equal(reenabled.enabled, true);
  assert.equal(reenabled.budget.tripped, false);
  assert.ok(reenabled.budget.usedTokens < 50_000);
});

test("AutonomyController escalates effort ONLY when unattended is enabled and budget usage is below 80%", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "clone-autonomy-esc-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await saveAutonomyConfig(dir, { ...DEFAULT_AUTONOMY_CONFIG, enabled: false, adaptiveEscalation: true, maxTokensPerWindow: 100_000 });
  const controller = new AutonomyController({ dataDirectory: dir, pricingTable: {} });
  await controller.start({ runTimer: false });
  t.after(() => controller.stop());

  assert.equal(controller.shouldEscalateEffort("low"), undefined);
  await controller.setConfig({ enabled: true });
  assert.equal(controller.shouldEscalateEffort("low"), "high");
  assert.equal(controller.shouldEscalateEffort("high"), undefined);

  const meter = new LiveUsageMeter(dir);
  await meter.recordWorkerCall({
    callKey: "esc:r1", modelId: "x", inputTokens: 85_000, outputTokens: 0,
    atMs: Date.now(), windowMs: 24 * 3600_000, pricing: {},
  });
  await controller.tick(Date.now());
  assert.equal(controller.shouldEscalateEffort("low"), undefined);
});

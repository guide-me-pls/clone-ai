import assert from "node:assert/strict";
import test from "node:test";

import { emptyRunMetrics, summarizeRecovery, summarizeUsage } from "../src/observability/run-metrics.ts";
import { buildHealthView, type HealthPayload } from "../src/product/health-view.ts";

function health(overrides: Partial<HealthPayload> = {}): HealthPayload {
  return {
    ok: true,
    pid: 1,
    uptimeMs: 1_000,
    journal: "ok",
    queue: { inFlight: 0, waiting: 0, limit: 4 },
    runs: emptyRunMetrics(),
    usage: summarizeUsage([]),
    recovery: summarizeRecovery([]),
    ...overrides,
  };
}

test("healthy runtime reports measured facts without inventing samples", () => {
  const view = buildHealthView(health(), { locale: "zh-CN", now: "2026-12-22T00:00:00.000Z" });
  assert.equal(view.status, "ok");
  assert.equal(view.generatedAt, "2026-12-22T00:00:00.000Z");
  const ttft = view.metrics.find((metric) => metric.id === "first-token");
  assert.equal(ttft?.value, "—");
  const recovery = view.metrics.find((metric) => metric.id === "recovery");
  assert.equal(recovery?.value, "—");
  assert.equal(view.checks.find((check) => check.id === "ttft")?.status, "unknown");
});

test("slow first token, queue pressure and recovery below 80% degrade health", () => {
  const view = buildHealthView(health({
    queue: { inFlight: 5, waiting: 6, limit: 4 },
    usage: summarizeUsage([{
      id: "usage",
      sequence: 1,
      type: "usage.recorded",
      occurredAt: "2026-12-22T00:00:00.000Z",
      payload: { firstTokenMs: 9_000, totalTokens: 100, costUsd: 0.02, modelCalls: 1 },
    }]),
    recovery: {
      decisions: 4,
      rerun: 2,
      reconciled: 1,
      blocked: 1,
      orphanRequeued: 1,
      orphanFailed: 0,
      requeuedRuns: 2,
      completedAfterRequeue: 1,
      successRate: 0.5,
    },
  }), { locale: "en" });
  assert.equal(view.status, "degraded");
  assert.equal(view.checks.find((check) => check.id === "queue")?.status, "degraded");
  assert.equal(view.checks.find((check) => check.id === "ttft")?.status, "degraded");
  assert.equal(view.checks.find((check) => check.id === "recovery")?.status, "degraded");
  assert.match(view.headline, /degraded/i);
});

test("an unreadable journal blocks the health view", () => {
  const view = buildHealthView(health({ ok: false, journal: "error" }), { locale: "zh-CN" });
  assert.equal(view.status, "blocked");
  assert.equal(view.checks.find((check) => check.id === "journal")?.status, "blocked");
});

test("a blocked product readiness record blocks the health view", () => {
  const view = buildHealthView(health(), {
    locale: "zh-CN",
    readiness: {
      ready: false,
      checkedAt: "2026-12-22T00:00:00.000Z",
      checks: [],
      blockers: ["unit-tests: fail — /Users/qihoo/project/test.ts: one case regressed"],
    },
  });
  assert.equal(view.status, "degraded");
  assert.equal(view.checks.find((check) => check.id === "readiness")?.status, "blocked");
  const detail = view.metrics.find((metric) => metric.id === "readiness")?.detail ?? "";
  assert.match(detail, /unit-tests/);
  assert.equal(detail.includes("/Users/"), false);
  assert.match(detail, /<path>/);
});

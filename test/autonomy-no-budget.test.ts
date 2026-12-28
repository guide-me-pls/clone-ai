/**
 * Contract: autonomy has no budget ceilings and old budget fields are dropped.
 * 契约：自治没有任何预算上限，旧的预算字段会被丢弃。
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  DEFAULT_AUTONOMY_CONFIG,
  AutonomyController,
  loadAutonomyConfig,
  saveAutonomyConfig,
} from "../src/autonomy/autonomy-controller.ts";

test("autonomy defaults and config carry no budget ceilings", () => {
  assert.equal(DEFAULT_AUTONOMY_CONFIG.enabled, false);
  for (const field of ["maxTokensPerWindow", "maxCostUsdPerWindow", "maxRunsPerWindow", "windowHours"]) {
    assert.equal(field in DEFAULT_AUTONOMY_CONFIG, false);
  }
  assert.deepEqual(Object.keys(DEFAULT_AUTONOMY_CONFIG).sort(), [
    "adaptiveEscalation", "autoAcceptOpportunities", "autoAcceptReview", "autoApproveReversible", "autoRepairFailures", "enabled",
  ]);
});

test("legacy budget fields in autonomy.json are ignored and dropped on the next write", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "clone-autonomy-nobudget-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await saveAutonomyConfig(dir, { ...DEFAULT_AUTONOMY_CONFIG, enabled: true });
  const statePath = join(dir, "autonomy.json");
  const legacy = JSON.parse(await readFile(statePath, "utf8")) as Record<string, unknown>;
  await writeFile(statePath, JSON.stringify({
    ...legacy,
    maxTokensPerWindow: 10_000,
    maxCostUsdPerWindow: 0.001,
    maxRunsPerWindow: 1,
    windowHours: 24,
    windowStartedAtMs: 1,
    tripped: true,
    autoDisabledReason: "Token 用量达到预算上限（旧）",
    actionsThisWindow: 500,
  }), "utf8");

  const loaded = await loadAutonomyConfig(dir);
  assert.equal(loaded.enabled, true);
  assert.equal("maxTokensPerWindow" in loaded, false);
  assert.equal("maxCostUsdPerWindow" in loaded, false);

  const controller = new AutonomyController({ dataDirectory: dir });
  await controller.start({ runTimer: false });
  t.after(() => controller.stop());
  const status = await controller.status();
  assert.equal(status.enabled, true, "a legacy trip flag must not disable autonomy");
  assert.equal("budget" in status, false);
  assert.equal("resetWindow" in controller, false);
  assert.equal("shouldEscalateEffort" in controller, false);
  assert.equal("checkModelCallAllowed" in controller, false);

  const cleaned = JSON.parse(await readFile(statePath, "utf8")) as Record<string, unknown>;
  for (const field of [
    "maxTokensPerWindow", "maxCostUsdPerWindow", "maxRunsPerWindow", "windowHours",
    "windowStartedAtMs", "tripped", "autoDisabledReason", "actionsThisWindow",
  ]) {
    assert.equal(field in cleaned, false, `${field} must be dropped from autonomy.json`);
  }
});

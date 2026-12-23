import assert from "node:assert/strict";
import test from "node:test";

import { evaluateProductReadiness, type ProductCheckResult } from "../src/product/readiness.ts";

function check(id: string, status: ProductCheckResult["status"], detail?: string): ProductCheckResult {
  return {
    id,
    command: `npm run ${id}`,
    status,
    durationMs: 1,
    ...(detail === undefined ? {} : { detail }),
  };
}

test("product readiness requires every check to pass", () => {
  const ready = evaluateProductReadiness([check("typecheck", "pass"), check("gate", "pass")], "2026-12-21T00:00:00.000Z");
  assert.equal(ready.ready, true);
  assert.deepEqual(ready.blockers, []);
  assert.equal(ready.checkedAt, "2026-12-21T00:00:00.000Z");

  const blocked = evaluateProductReadiness([
    check("typecheck", "pass"),
    check("gate", "fail", "one case regressed"),
    check("unit-tests", "skipped"),
  ]);
  assert.equal(blocked.ready, false);
  assert.deepEqual(blocked.blockers, [
    "gate: fail — one case regressed",
    "unit-tests: skipped",
  ]);
});

test("an empty check list is not ready", () => {
  assert.equal(evaluateProductReadiness([]).ready, false);
});

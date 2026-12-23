import assert from "node:assert/strict";
import test from "node:test";

import { createSimDesktop } from "../benchmark/skydive/desktop-sim.mjs";
import { SKYDIVE_SCENARIOS } from "../benchmark/skydive/scenarios.mjs";

/**
 * Hermetic tests for the Skydive desktop simulator and scenario contracts.
 *
 * Skydive 实时协作模拟器与场景契约的无模型测试。
 */

function scenario(id: string) {
  const found = SKYDIVE_SCENARIOS.find((item) => item.id === id);
  assert.ok(found, `scenario ${id} must exist`);
  return found;
}

test("Skydive scenarios cover user-priority, allowlist safety, ref lifecycle and batch behavior", () => {
  const categories = new Set(SKYDIVE_SCENARIOS.map((item) => item.category));
  for (const required of ["user-priority", "safety", "ref-lifecycle", "batch"]) {
    assert.ok(categories.has(required), `missing category ${required}`);
  }
});

test("user-priority guard blocks writes right after simulated user input while allowing snapshot", () => {
  const sim = createSimDesktop(scenario("skydive-basic-fill-save"));
  sim.handle("snapshot");
  sim.injectUserActivity("click");
  sim.advanceClock(350);
  sim.injectUserActivity("key");
  const refused = sim.handle("click", { x: 0.5, y: 0.5 });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /user is active/i);
  const snap = sim.handle("snapshot");
  assert.equal(snap.isError, undefined);
});

test("a batch stops immediately when user switches away from the target app mid-batch", () => {
  const sim = createSimDesktop(scenario("skydive-user-switch-app-aborts-batch"));
  let switched = false;
  sim.setAfterMutationHook(() => {
    if (!switched) { switched = true; sim.injectUserActivity("switch-app"); }
  });
  sim.handle("snapshot");
  const nodes = JSON.parse(sim.handle("snapshot").text).nodes;
  const fa = nodes.find((n: { title?: string; ref?: string }) => n.title === "Alpha" && n.ref)?.ref;
  const fb = nodes.find((n: { title?: string; ref?: string }) => n.title === "Beta" && n.ref)?.ref;
  const res = sim.handle("act", { actions: [{ name: "set_text", ref: fa, text: "A1" }, { name: "set_text", ref: fb, text: "B2" }] });
  assert.equal(res.isError, true, "batch must fail after foreground app switch");
  assert.equal(sim.state.foregroundBundleId, "com.example.Browser");
  const windows = sim.state.windows as Array<{ controls: Array<{ id: string; value?: string }> }>;
  const beta = windows[0]!.controls.find((c) => c.id === "fb")!;
  assert.notEqual(beta.value, "B2", "actions after app switch must not execute");
});

test("single actions invalidate refs and require a fresh snapshot", () => {
  const sim = createSimDesktop(scenario("skydive-basic-fill-save"));
  const nodes = JSON.parse(sim.handle("snapshot").text).nodes;
  const refs = nodes.filter((n: { ref?: string }) => n.ref).map((n: { ref: string }) => n.ref);
  const first = sim.handle("set_text", { ref: refs[0], text: "Alpha" });
  assert.equal(first.isError, undefined);
  const second = sim.handle("set_text", { ref: refs[0], text: "Beta" });
  assert.equal(second.isError, true, "reused ref after single action must be refused");
});

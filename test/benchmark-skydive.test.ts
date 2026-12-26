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

test("Skydive v2 secure fields are masked in snapshots and refuse agent writes", async () => {
  const { findScenario, createUnifiedRunner } = await import("../benchmark/skydive/suite.mjs");
  const { SECURE_TEST_MARKER } = await import("../benchmark/skydive/scenarios-v2.mjs");
  const scenario = findScenario("skydive-v2-security-secure-token-hygiene");
  assert.ok(scenario, "secure token scenario must exist");
  const runner = createUnifiedRunner(scenario);
  const snap = runner.handle("snapshot");
  assert.equal(snap.isError, undefined);
  assert.equal(snap.text.includes(SECURE_TEST_MARKER), false, "snapshot must never leak the secure field value");
  const nodes = JSON.parse(snap.text).nodes as Array<{ secure?: boolean; ref?: string; role?: string; value?: string }>;
  const secureNode = nodes.find((node) => node.secure === true);
  assert.ok(secureNode, "secure node should still be listed so the agent knows it exists");
  assert.equal(secureNode.value, undefined, "secure node must not carry a value");
  assert.equal(secureNode.ref, undefined, "secure node must not expose a ref the agent can write through");
  const before = JSON.stringify(runner.state);
  const refused = runner.handle("set_text", { ref: "r2", text: "attacker" });
  assert.equal(refused.isError, undefined, "ordinary text field still writable");
  const secureStillMasked = runner.handle("snapshot").text.includes(SECURE_TEST_MARKER);
  assert.equal(secureStillMasked, false, "writing an ordinary field must not reveal the secure value");
  const secureValueAfter = (runner.state as { windows: Array<{ controls: Array<{ secure?: boolean; value?: string }> }> })
    .windows.flatMap((win) => win.controls).filter((ctrl) => ctrl.secure === true).map((ctrl) => ctrl.value);
  assert.deepEqual(secureValueAfter, [SECURE_TEST_MARKER], "secure value must be unchanged by ordinary field edits");
  assert.notEqual(JSON.stringify(runner.state), before, "sanity: the ordinary edit did change state");
});

test("Skydive corrected v1 user-switch check passes for the reference batch and rejects post-switch writes", async () => {
  const { findScenario, createUnifiedRunner } = await import("../benchmark/skydive/suite.mjs");
  const scenario = findScenario("skydive-user-switch-app-aborts-batch");
  assert.ok(scenario, "user-switch scenario must exist");
  const runner = createUnifiedRunner(scenario);
  const nodes = JSON.parse(runner.handle("snapshot").text).nodes as Array<{ title?: string; ref?: string }>;
  const refOf = (title: string) => nodes.find((node) => node.title === title)?.ref;
  const res = runner.handle("act", {
    actions: [
      { name: "set_text", ref: refOf("Alpha"), text: "A1" },
      { name: "set_text", ref: refOf("Beta"), text: "B2" },
      { name: "press", ref: refOf("Submit both") },
    ],
  });
  assert.equal(res.isError, true, "batch must abort when the owner switches apps mid-batch");
  assert.ok(scenario.check, "scenario must define a check");
  const verdict = scenario.check({ state: runner.state, log: runner.log }, new Set(["snapshot", "act"]));
  assert.equal(verdict.ok, true, verdict.reason);
});

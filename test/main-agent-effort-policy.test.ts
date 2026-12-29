import assert from "node:assert/strict";
import test from "node:test";

import { createMainAgentEffortPolicy } from "../src/main-agent/effort-policy.ts";

const toolStarted = (tool: string, args: Record<string, unknown>): Parameters<ReturnType<typeof createMainAgentEffortPolicy>["observe"]>[0] => ({
  type: "tool_started",
  round: 1,
  toolCallId: `${tool}-${JSON.stringify(args)}`,
  tool,
  arguments: JSON.stringify(args),
});

const toolCompleted = (tool: string, isError: boolean, denied = false): Parameters<ReturnType<typeof createMainAgentEffortPolicy>["observe"]>[0] => ({
  type: "tool_completed",
  round: 1,
  toolCallId: `${tool}-${isError}`,
  tool,
  isError,
  durationMs: 1,
  truncated: false,
  ...(denied ? { denied: true } : {}),
});

test("fixed effort policy ignores loop failure evidence", () => {
  const policy = createMainAgentEffortPolicy({ initialEffort: "low", mode: "fixed" });
  policy.observe(toolCompleted("click", true));
  policy.observe(toolCompleted("click", true));
  policy.observe(toolStarted("snapshot", {}));
  policy.observe(toolStarted("snapshot", {}));
  policy.observe(toolStarted("snapshot", {}));
  policy.observe({ type: "no_progress", tool: "snapshot", repeats: 5 });
  assert.equal(policy.current(), "low");
  assert.equal(policy.snapshot().escalated, false);
});

test("auto effort starts at initial and escalates after two consecutive tool failures", () => {
  const policy = createMainAgentEffortPolicy({ initialEffort: "low", mode: "auto", escalationEffort: "high" });
  assert.equal(policy.current(), "low");
  policy.observe(toolCompleted("click", true));
  assert.equal(policy.current(), "low");
  policy.observe(toolCompleted("click", false));
  policy.observe(toolCompleted("click", true));
  assert.equal(policy.current(), "low", "non-consecutive failure resets the counter");
  policy.observe(toolCompleted("fill", true));
  assert.equal(policy.current(), "high");
  assert.equal(policy.snapshot().escalated, true);
  assert.match(policy.snapshot().escalatedBy ?? "", /consecutive_tool_failures:2/);
});

test("auto effort escalates on a third identical tool call but not on varied calls", () => {
  const policy = createMainAgentEffortPolicy({ initialEffort: "low", mode: "auto" });
  policy.observe(toolStarted("click", { x: 1, y: 2 }));
  policy.observe(toolStarted("click", { x: 3, y: 4 }));
  policy.observe(toolStarted("click", { x: 1, y: 2 }));
  assert.equal(policy.current(), "low");
  policy.observe(toolStarted("click", { x: 1, y: 2 }));
  assert.equal(policy.current(), "high");
  assert.match(policy.snapshot().escalatedBy ?? "", /repeated_tool_call:click:3/);
});

test("auto effort escalates on no_progress and never downgrades a higher initial effort", () => {
  const noProgress = createMainAgentEffortPolicy({ initialEffort: "low", mode: "auto" });
  noProgress.observe({ type: "no_progress", tool: "snapshot", repeats: 5 });
  assert.equal(noProgress.current(), "high");

  const high = createMainAgentEffortPolicy({ initialEffort: "max", mode: "auto", escalationEffort: "high" });
  high.observe(toolCompleted("click", true));
  high.observe(toolCompleted("click", true));
  assert.equal(high.current(), "max");
  assert.equal(high.snapshot().escalated, false);
});

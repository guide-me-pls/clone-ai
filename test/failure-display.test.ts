import assert from "node:assert/strict";
import test from "node:test";

import { describeFailureForOwner, failureDetailForOwner } from "../src/core/failure-display.ts";

test("a provider-blocked answer gets a Chinese summary and next step", () => {
  const display = describeFailureForOwner(
    "The model stopped without completing an answer (finish_reason: content_filter).",
  );
  assert.match(display.summary, /提供方拦截或中止/);
  assert.match(display.guidance, /重试|换一种说法/);
  assert.equal(display.permissionBlocked, false);
});

test("a plain stop notice without a known category stays generic", () => {
  const display = describeFailureForOwner("upstream returned an implausible token count");
  assert.equal(display.summary, "Worker 执行失败。");
});

test("a missing-capability failure is not reported as a permission problem", () => {
  const display = describeFailureForOwner("No adapter is registered for agent researcher.");
  assert.match(display.summary, /缺少完成这一步所需的能力/);
  // Only the unrestricted-sandbox refusal is a permission problem. A missing
  // capability is fixed by rebinding a worker; flagging it as permissionBlocked
  // makes the opportunity card tell the owner to allow unrestricted runs instead.
  // 只有"没有强制沙箱"的拒绝才算权限问题。缺少能力的修法是改绑 Worker；
  // 若标成 permissionBlocked，机会卡片会让所有者去允许不受限运行，而不是改绑 Worker。
  assert.equal(display.permissionBlocked, false);
});

test("a budget failure keeps its concrete detail instead of the generic retry-budget summary", () => {
  const display = describeFailureForOwner(
    "Agent execution failed: Autonomy budget exceeded: unattended mode auto-disabled (Token 用量达到预算上限（实时已用 5,065,513 / 上限 5,000,000）)",
  );
  assert.equal(display.summary, "Token 用量达到预算上限（实时已用 5,065,513 / 上限 5,000,000）");
  assert.doesNotMatch(display.summary, /重试预算|Agent execution failed|Autonomy budget exceeded/);
});

test("failureDetailForOwner strips the runtime wrapper and keeps the concrete reason", () => {
  assert.equal(
    failureDetailForOwner("Agent execution failed: Required input missing: vendor/three.module.js"),
    "Required input missing: vendor/three.module.js",
  );
  assert.equal(
    failureDetailForOwner("Agent execution failed: Autonomy budget exceeded: unattended mode auto-disabled (Token 用量达到预算上限（实时已用 5,065,513 / 上限 5,000,000）)"),
    "Token 用量达到预算上限（实时已用 5,065,513 / 上限 5,000,000）",
  );
  assert.equal(failureDetailForOwner("Verification failed. 报告缺失"), "Verification failed. 报告缺失");
  assert.equal(failureDetailForOwner(""), "");
});

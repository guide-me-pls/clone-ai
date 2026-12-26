import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { runAgentLoop } from "../../src/agent/loop.ts";

test("maxDurationMs interrupts a hanging model call instead of waiting forever", { timeout: 1_500 }, async () => {
  const t0 = Date.now();
  const result = await runAgentLoop({
    model: {
      complete(request) {
        return new Promise((_, reject) => {
          const signal = request.signal;
          signal?.addEventListener("abort", () => {
            reject(signal.reason ?? new DOMException("aborted", "AbortError"));
          }, { once: true });
        });
      },
    },
    tools: [],
    messages: [{ role: "user", content: "hi" }],
    maxDurationMs: 120,
  });

  assert.equal(result.terminalReason, "budget_exhausted");
  assert.ok(Date.now() - t0 < 1_500);
});

test("maxDurationMs aborts a cooperative slow model that resolves late", async () => {
  const t0 = Date.now();
  const result = await runAgentLoop({
    model: {
      async complete() {
        await delay(400);
        return { content: "too late", toolCalls: [] };
      },
    },
    tools: [],
    messages: [{ role: "user", content: "hi" }],
    maxDurationMs: 100,
  });

  assert.equal(result.terminalReason, "budget_exhausted");
  assert.ok(Date.now() - t0 < 350);
});

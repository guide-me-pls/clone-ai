import assert from "node:assert/strict";
import test from "node:test";

import {
  runAgentLoop,
  type AgentLoopEvent,
  type AgentMessage,
  type AgentModel,
  type AgentModelRequest,
  type AgentModelResponse,
  type AgentToolSpec,
} from "../src/agent/loop.ts";

type Scripted = AgentModelResponse | ((request: AgentModelRequest) => AgentModelResponse | Promise<AgentModelResponse>);

/**
 * A fake model that returns scripted responses in order and records requests.
 * 按顺序返回脚本化响应并记录请求的假模型。
 */
function scriptedModel(responses: Scripted[], requests: AgentModelRequest[] = []): AgentModel {
  let index = 0;
  return {
    async complete(request) {
      requests.push(request);
      const next = responses[Math.min(index, responses.length - 1)];
      index += 1;
      if (next === undefined) throw new Error("No scripted response.");
      return typeof next === "function" ? await next(request) : next;
    },
  };
}

/**
 * A tool with a name, a runner, and an optional parallel-safe flag.
 * 带名称、运行函数与可选并行安全标记的工具。
 */
function tool(
  name: string,
  run: AgentToolSpec["run"],
  parallelSafe = false,
): AgentToolSpec {
  return { name, description: name, parallelSafe, run };
}

function userMessage(content: string): AgentMessage {
  return { role: "user", content };
}

function call(id: string, name: string, args: Record<string, unknown> = {}): NonNullable<AgentModelResponse["toolCalls"]>[number] {
  return { id, name, arguments: JSON.stringify(args) };
}

async function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("Timed out waiting for the condition.");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("a final answer completes the turn and streams deltas", async () => {
  const deltas: string[] = [];
  const model: AgentModel = {
    async complete(request) {
      request.onDelta?.("hello");
      return { content: "hello", toolCalls: [], usage: { totalTokens: 12, modelCalls: 1 } };
    },
  };
  const result = await runAgentLoop({
    model,
    tools: [],
    messages: [{ role: "system", content: "system" }, userMessage("hi")],
    onDelta: (delta) => deltas.push(delta),
  });
  assert.equal(result.terminalReason, "completed");
  assert.equal(result.reply, "hello");
  assert.deepEqual(deltas, ["hello"]);
  assert.equal(result.usage.totalTokens, 12);
  assert.equal(result.rounds, 1);
});

test("tool calls continue the turn and results stay paired", async () => {
  const requests: AgentModelRequest[] = [];
  const model = scriptedModel([
    { content: "Checking.", toolCalls: [call("t1", "read_note", { path: "note.md" })] },
    { content: "Done.", toolCalls: [] },
  ], requests);
  const read = tool("read_note", async () => ({ content: "blue" }), true);
  const result = await runAgentLoop({
    model,
    tools: [read],
    messages: [userMessage("read it")],
  });

  assert.equal(result.terminalReason, "completed");
  assert.equal(result.reply, "Checking.Done.");
  assert.equal(result.toolCalls, 1);
  assert.equal(result.messages.length, 4);
  assert.deepEqual(result.messages[1], {
    role: "assistant",
    content: "Checking.",
    toolCalls: [call("t1", "read_note", { path: "note.md" })],
  });
  assert.deepEqual(result.messages[2], { role: "tool", toolCallId: "t1", content: "blue" });
  assert.equal(requests.length, 2);
  assert.equal(requests[1]!.messages[2]!.role, "tool");
});

test("safe tools run together and an unsafe tool is a barrier", async () => {
  const order: string[] = [];
  let releaseSafe: () => void = () => undefined;
  let releaseUnsafe: () => void = () => undefined;
  const safeGate = new Promise<void>((resolve) => { releaseSafe = resolve; });
  const unsafeGate = new Promise<void>((resolve) => { releaseUnsafe = resolve; });

  const makeSafe = (name: string): AgentToolSpec => tool(name, async () => {
    order.push(`${name}:start`);
    await safeGate;
    order.push(`${name}:end`);
    return { content: name };
  }, true);
  const unsafe = tool("mutate", async () => {
    order.push("mutate:start");
    await unsafeGate;
    order.push("mutate:end");
    return { content: "mutated" };
  }, false);
  const after = tool("after", async () => {
    order.push("after:start");
    return { content: "after" };
  }, true);

  const model = scriptedModel([
    { content: null, toolCalls: [call("a", "safe_a"), call("b", "safe_b"), call("c", "mutate"), call("d", "after")] },
    { content: "Done.", toolCalls: [] },
  ]);
  const running = runAgentLoop({
    model,
    tools: [makeSafe("safe_a"), makeSafe("safe_b"), unsafe, after],
    messages: [userMessage("run")],
  });

  await waitFor(() => order.includes("safe_a:start") && order.includes("safe_b:start"));
  assert.equal(order.includes("mutate:start"), false);
  releaseSafe();
  await waitFor(() => order.includes("mutate:start"));
  assert.deepEqual(order.filter((entry) => entry.endsWith(":end")), ["safe_a:end", "safe_b:end"]);
  releaseUnsafe();
  const result = await running;
  assert.equal(result.terminalReason, "completed");
  assert.equal(order.indexOf("after:start") > order.indexOf("mutate:end"), true);
});

test("max rounds ends with a typed max_turns reason", async () => {  let calls = 0;
  const model = scriptedModel([
    () => ({ content: null, toolCalls: [call("t", "noop")] }),
  ]);
  const result = await runAgentLoop({
    model,
    tools: [tool("noop", async () => { calls += 1; return { content: "ok" }; })],
    messages: [userMessage("loop")],
    maxRounds: 2,
  });
  assert.equal(result.terminalReason, "max_turns");
  assert.equal(result.rounds, 2);
  assert.equal(calls, 2);
  assert.match(result.error ?? "", /2-round/);
});

test("without a round cap the model decides when to stop", async () => {
  let calls = 0;
  // The calls make progress (each result changes), so the no-progress guard
  // does not apply: this test is about the absence of a round cap.
  // 这些调用有进展（每次结果不同），因此不触发"没有进展"守卫：本测试验证的是没有轮次上限。
  const responses: Scripted[] = Array.from({ length: 12 }, (_, index) => ({
    content: null,
    toolCalls: [call(`t${index}`, "noop", { step: index })],
  }));
  responses.push({ content: "done", toolCalls: [] });
  const result = await runAgentLoop({
    model: scriptedModel(responses),
    tools: [tool("noop", async () => { calls += 1; return { content: `ok ${calls}` }; })],
    messages: [userMessage("loop")],
  });
  // More than the old default of 8 rounds: the loop kept going because the
  // model kept asking for tools, and stopped when it answered.
  // 超过旧的 8 轮默认值：模型继续请求工具，循环就继续；模型回答后循环停止。
  assert.equal(result.terminalReason, "completed");
  assert.equal(result.rounds, 13);
  assert.equal(calls, 12);
});

test("a tool-call budget skips later calls but keeps every result paired", async () => {
  let executed = 0;
  const model = scriptedModel([
    { content: null, toolCalls: [call("a", "one"), call("b", "one")] },
    { content: "Done.", toolCalls: [] },
  ]);
  const result = await runAgentLoop({
    model,
    tools: [tool("one", async () => { executed += 1; return { content: "one" }; }, true)],
    messages: [userMessage("run")],
    maxToolCalls: 1,
  });
  assert.equal(result.terminalReason, "budget_exhausted");
  assert.equal(executed, 1);
  assert.equal(result.toolCalls, 1);
  const toolMessages = result.messages.filter((message) => message.role === "tool");
  assert.equal(toolMessages.length, 2);
  assert.match(String(toolMessages[1]!.content), /budget/);
});


test("the tool-call budget counts the whole turn, not one batch", async () => {
  // Calls already run in earlier rounds are part of the budget.
  // 前几轮已经执行的调用同样计入预算。
  let executed = 0;
  const model = scriptedModel([
    { content: null, toolCalls: [call("a", "one")] },
    { content: null, toolCalls: [call("b", "one")] },
    { content: null, toolCalls: [call("c", "one")] },
    { content: "Done.", toolCalls: [] },
  ]);
  const result = await runAgentLoop({
    model,
    tools: [tool("one", async () => { executed += 1; return { content: "one" }; }, true)],
    messages: [userMessage("run")],
    maxToolCalls: 2,
  });
  assert.equal(executed, 2);
  assert.equal(result.terminalReason, "budget_exhausted");
});

test("abort stops the turn and marks the in-flight tool cancelled", async () => {
  const controller = new AbortController();
  let started = false;
  const model = scriptedModel([
    { content: null, toolCalls: [call("t", "slow")] },
  ]);
  const slow = tool("slow", async (_args, context) => {
    started = true;
    await new Promise<void>((_resolve, reject) => {
      context.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
    return { content: "never" };
  }, false);
  const running = runAgentLoop({
    model,
    tools: [slow],
    messages: [userMessage("wait")],
    signal: controller.signal,
  });
  await waitFor(() => started);
  controller.abort();
  const result = await running;
  assert.equal(result.terminalReason, "aborted");
  const toolMessage = result.messages.find((message) => message.role === "tool");
  assert.match(String(toolMessage?.content), /cancelled/);
});

test("a retryable model error is retried and then succeeds", async () => {
  let attempts = 0;
  const model: AgentModel = {
    async complete() {
      attempts += 1;
      if (attempts === 1) throw Object.assign(new Error("rate limited"), { status: 429 });
      return { content: "ok", toolCalls: [] };
    },
  };
  const result = await runAgentLoop({
    model,
    tools: [],
    messages: [userMessage("hi")],
    retry: { maxAttempts: 2, baseDelayMs: 0 },
  });
  assert.equal(attempts, 2);
  assert.equal(result.terminalReason, "completed");
  assert.equal(result.reply, "ok");
});

test("oversized tool results are middle-truncated", async () => {
  const events: AgentLoopEvent[] = [];
  const model = scriptedModel([
    { content: null, toolCalls: [call("t", "big")] },
    { content: "Done.", toolCalls: [] },
  ]);
  const big = tool("big", async () => ({ content: "x".repeat(20_000) }), true);
  const result = await runAgentLoop({
    model,
    tools: [big],
    messages: [userMessage("read")],
    toolResultBudget: { perResultChars: 1_000 },
    onEvent: (event) => { events.push(event); },
  });
  const toolMessage = result.messages.find((message) => message.role === "tool");
  assert.ok((toolMessage?.content?.length ?? 0) <= 1_000);
  assert.match(String(toolMessage?.content ?? ""), /characters truncated/);
  const completed = events.find((event) => event.type === "tool_completed");
  assert.equal(completed?.type === "tool_completed" && completed.truncated, true);
});

test("compaction runs before the model call when the estimate crosses the threshold", async () => {
  const requests: AgentModelRequest[] = [];
  const events: AgentLoopEvent[] = [];
  const model = scriptedModel([{ content: "ok", toolCalls: [] }], requests);
  const result = await runAgentLoop({
    model,
    tools: [],
    messages: [{ role: "system", content: "system" }, userMessage("x".repeat(4_000))],
    compactThresholdTokens: 1,
    compact: async (messages) => [messages[0]!, userMessage("compacted")],
    onEvent: (event) => { events.push(event); },
  });
  assert.equal(result.terminalReason, "completed");
  assert.equal(requests[0]!.messages[1]!.content, "compacted");
  assert.equal(events.some((event) => event.type === "compaction"), true);
});

test("an unknown tool becomes an error result and the turn continues", async () => {
  const model = scriptedModel([
    { content: null, toolCalls: [call("t", "missing")] },
    { content: "Done.", toolCalls: [] },
  ]);
  const result = await runAgentLoop({
    model,
    tools: [],
    messages: [userMessage("call it")],
  });
  assert.equal(result.terminalReason, "completed");
  const toolMessage = result.messages.find((message) => message.role === "tool");
  assert.match(String(toolMessage?.content), /No tool named missing/);
});

test("authorization denial is returned to the model and the turn continues", async () => {
  let executed = 0;
  const events: AgentLoopEvent[] = [];
  const model = scriptedModel([
    { content: null, toolCalls: [call("t", "write")] },
    { content: "Done.", toolCalls: [] },
  ]);
  const result = await runAgentLoop({
    model,
    tools: [tool("write", async () => { executed += 1; return { content: "ok" }; })],
    messages: [userMessage("write")],
    authorize: () => ({ behavior: "deny", reason: "the owner did not allow writes" }),
    onEvent: (event) => { events.push(event); },
  });
  assert.equal(result.terminalReason, "completed");
  assert.equal(executed, 0);
  const toolMessage = result.messages.find((message) => message.role === "tool");
  assert.match(String(toolMessage?.content), /Refused: the owner did not allow writes/);
  const decision = events.find((event) => event.type === "tool_decision");
  assert.equal(decision?.type === "tool_decision" && decision.behavior, "deny");
  const completed = events.find((event) => event.type === "tool_completed");
  assert.equal(completed?.type === "tool_completed" && completed.denied, true);
});

test("a pre-tool hook can rewrite input and a deny overrides an allow", async () => {
  const seen: Array<Record<string, unknown>> = [];
  const model = scriptedModel([
    { content: null, toolCalls: [call("t", "write", { path: "a" })] },
    { content: "Done.", toolCalls: [] },
  ]);
  const result = await runAgentLoop({
    model,
    tools: [tool("write", async (args) => { seen.push(args); return { content: "ok" }; })],
    messages: [userMessage("write")],
    authorize: () => ({ behavior: "allow" }),
    hooks: {
      preToolUse: () => ({ behavior: "allow", updatedInput: { path: "b" } }),
    },
  });
  assert.equal(result.terminalReason, "completed");
  assert.deepEqual(seen, [{ path: "b" }]);

  let executed = 0;
  const deniedModel = scriptedModel([
    { content: null, toolCalls: [call("t", "write")] },
    { content: "Done.", toolCalls: [] },
  ]);
  const denied = await runAgentLoop({
    model: deniedModel,
    tools: [tool("write", async () => { executed += 1; return { content: "ok" }; })],
    messages: [userMessage("write")],
    authorize: () => ({ behavior: "allow" }),
    hooks: { preToolUse: () => ({ behavior: "deny", reason: "hook says no" }) },
  });
  assert.equal(denied.terminalReason, "completed");
  assert.equal(executed, 0);
  assert.match(String(denied.messages.find((message) => message.role === "tool")?.content), /Refused: hook says no/);
});

test("an ask is resolved by requestApproval and becomes a denial without it", async () => {
  let executed = 0;
  const model = scriptedModel([
    { content: null, toolCalls: [call("t", "send")] },
    { content: "Done.", toolCalls: [] },
  ]);
  const approved = await runAgentLoop({
    model,
    tools: [tool("send", async () => { executed += 1; return { content: "sent" }; })],
    messages: [userMessage("send")],
    authorize: () => ({ behavior: "ask", reason: "external effect" }),
    requestApproval: () => true,
  });
  assert.equal(approved.terminalReason, "completed");
  assert.equal(executed, 1);

  const denied = await runAgentLoop({
    model: scriptedModel([
      { content: null, toolCalls: [call("t", "send")] },
      { content: "Done.", toolCalls: [] },
    ]),
    tools: [tool("send", async () => ({ content: "sent" }))],
    messages: [userMessage("send")],
    authorize: () => ({ behavior: "ask", reason: "external effect" }),
  });
  assert.equal(denied.terminalReason, "completed");
  assert.match(String(denied.messages.find((message) => message.role === "tool")?.content), /Approval was not granted/);
});

test("a post-tool hook sees the result and cannot break the turn", async () => {
  const observed: string[] = [];
  const model = scriptedModel([
    { content: null, toolCalls: [call("t", "read")] },
    { content: "Done.", toolCalls: [] },
  ]);
  const result = await runAgentLoop({
    model,
    tools: [tool("read", async () => ({ content: "content" }))],
    messages: [userMessage("read")],
    hooks: {
      postToolUse: ({ result: toolResult }) => {
        observed.push(toolResult.content);
        throw new Error("telemetry only");
      },
    },
  });
  assert.equal(result.terminalReason, "completed");
  assert.deepEqual(observed, ["content"]);
});

test("a malformed tool call becomes a tool error the model can correct", async () => {
  // parseArguments returned {} for a truncated or non-object payload, so the tool
  // ran with no arguments (or its defaults) instead of reporting the error.
  // parseArguments 对截断或非对象载荷返回 {}，于是工具在无参数（或默认值）下运行，而不是报告错误。
  let executed = 0;
  const model = scriptedModel([
    { content: null, toolCalls: [{ id: "t1", name: "read_file", arguments: "{\"path\": \"src/a" }] },
    { content: "done", toolCalls: [] },
  ]);
  const result = await runAgentLoop({
    model,
    tools: [tool("read_file", async () => { executed += 1; return { content: "should not run" }; })],
    messages: [userMessage("read it")],
  });
  assert.equal(result.terminalReason, "completed");
  assert.equal(executed, 0, "a malformed call must not execute the tool");
  const message = result.messages.find((item) => item.role === "tool");
  assert.match(String(message?.content), /Unterminated string|JSON object/);
});

test("a timed-out call is retried while a user abort is not", async () => {
  let attempts = 0;
  const model: AgentModel = {
    async complete() {
      attempts += 1;
      if (attempts === 1) throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      return { content: "ok", toolCalls: [] };
    },
  };
  const result = await runAgentLoop({
    model,
    tools: [],
    messages: [userMessage("hi")],
    retry: { maxAttempts: 2, baseDelayMs: 0 },
  });
  assert.equal(attempts, 2, "a timeout is retryable");
  assert.equal(result.reply, "ok");

  let abortedAttempts = 0;
  const aborting: AgentModel = {
    async complete() { abortedAttempts += 1; throw new DOMException("cancelled", "AbortError"); },
  };
  const aborted = await runAgentLoop({ model: aborting, tools: [], messages: [userMessage("hi")], retry: { maxAttempts: 3, baseDelayMs: 0 } });
  assert.equal(abortedAttempts, 1, "an abort is not retried");
  assert.equal(aborted.terminalReason, "model_error");
});

test("an answer cut off by the output limit is a failure, not a completed turn", async () => {
  // finish_reason was parsed by no one, so a message truncated mid-sentence
  // was reported as a finished answer.
  // 没有任何一方读取 finish_reason，因此在句子中间被截断的消息被报成了完整回答。
  const model: AgentModel = {
    async complete() {
      return { content: "The fix is to change the", toolCalls: [], finishReason: "length" };
    },
  };
  const result = await runAgentLoop({ model, tools: [], messages: [userMessage("fix it")] });
  assert.equal(result.terminalReason, "model_error");
  assert.match(result.error ?? "", /cut off/);
});

test("a content_filter finish reason fails the turn instead of completing it", async () => {
  // A filtered response is a stop, not an answer; the loop used to keep it as
  // the completed reply because only length/max_tokens were read.
  // 被过滤的回答是停止而不是回答；循环过去只读 length/max_tokens，因此把它当成了完成的回复。
  const model: AgentModel = {
    async complete() {
      return { content: "Blocked answer", toolCalls: [], finishReason: "content_filter" };
    },
  };
  const result = await runAgentLoop({ model, tools: [], messages: [userMessage("hi")] });
  assert.equal(result.terminalReason, "model_error");
  assert.match(result.error ?? "", /content_filter|stopped without completing/);
  assert.equal(result.reply, "Blocked answer");
});

test("an unknown finish reason fails the turn", async () => {
  const model: AgentModel = {
    async complete() {
      return { content: "partial", toolCalls: [], finishReason: "safety" };
    },
  };
  const result = await runAgentLoop({ model, tools: [], messages: [userMessage("hi")] });
  assert.equal(result.terminalReason, "model_error");
  assert.match(result.error ?? "", /safety/);
});

test("a normal stop finish reason still completes", async () => {
  const model: AgentModel = {
    async complete() {
      return { content: "done", toolCalls: [], finishReason: "stop" };
    },
  };
  const result = await runAgentLoop({ model, tools: [], messages: [userMessage("hi")] });
  assert.equal(result.terminalReason, "completed");
  assert.equal(result.reply, "done");
});

test("the token estimate is calibrated against the provider, not a fixed ratio", async () => {
  // Measured on this machine: the same Chinese text costs 265 tokens on
  // kimi-k3.1-pro and 346 on gpt-6.1-terra, and code costs 2.0-2.6 characters
  // per token where Latin prose costs 3.2-4.4. A fixed ratio is wrong for at
  // least two of those, so the estimate must learn from usage.prompt_tokens.
  // 在本机实测：同一段中文在 kimi-k3.1-pro 上是 265 token、gpt-6.1-terra 上是 346；
  // 代码每 token 2.0-2.6 字符，而拉丁散文 3.2-4.4。固定比例至少对其中两种是错的，
  // 因此估算必须从 usage.prompt_tokens 学习。
  const { TokenCalibrator, estimateTokens, BOOTSTRAP_CHARS_PER_TOKEN } = await import("../src/agent/token-estimate.ts");
  const text = "abcd".repeat(100);
  const messages = [{ role: "user" as const, content: text }];

  const bootstrap = estimateTokens(messages, []);
  assert.equal(bootstrap.tokens, Math.ceil(400 / BOOTSTRAP_CHARS_PER_TOKEN));
  assert.equal(bootstrap.source, "bootstrap", "before any response the estimate says it is a guess");

  // A provider that charges 2 characters per token teaches a different ratio.
  // 一个按每 token 2 字符计费的 Provider 会教出不同的比例。
  const cheap = new TokenCalibrator();
  cheap.observe(400, 200);
  assert.equal(cheap.charsPerToken, 2);
  const calibrated = estimateTokens(messages, [], cheap);
  assert.equal(calibrated.tokens, 200);
  assert.equal(calibrated.source, "calibrated");

  // A second, different report moves the ratio by the smoothing weight, not to
  // the new value: one odd request must not throw the estimate.
  // 第二个不同报告只按平滑权重移动，而不是直接取新值：单个异常请求不能推翻估算。
  // 第二个不同报告只按平滑权重移动，而不是直接取新值：单个异常请求不能推翻估算。
  cheap.observe(400, 100);
  assert.ok(cheap.charsPerToken > 2 && cheap.charsPerToken < 4);

  // An image is a fixed cost, not its data-URL length.
  // 图片是固定成本，与 data URL 长度无关。
  const image = estimateTokens([{ role: "user", content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${"A".repeat(5_000_000)}` } }] }], []);
  assert.equal(image.tokens, 1_568);

  // A report outside the plausible band is not for this request.
  // 超出可信区间的报告不属于这次请求。
  const guarded = new TokenCalibrator();
  guarded.observe(400, 1);
  assert.equal(guarded.samples, 0, "an implausible ratio is ignored");
});

test("an answer cut off by the output limit is a failure, not a completed turn", async () => {
  // finish_reason was parsed by no one, so a message truncated mid-sentence
  // was reported as a finished answer.
  // 没有任何一方读取 finish_reason，因此在句子中间被截断的消息被报成了完整回答。
  const model: AgentModel = {
    async complete() {
      return { content: "The fix is to change the", toolCalls: [], finishReason: "length" };
    },
  };
  const result = await runAgentLoop({ model, tools: [], messages: [userMessage("fix it")] });
  assert.equal(result.terminalReason, "model_error");
  assert.match(result.error ?? "", /cut off/);
});

test("a near-limit turn is told to wrap up and can answer", async () => {
  const requests: AgentModelRequest[] = [];
  const model = scriptedModel([
    { content: "work", toolCalls: [call("t1", "noop")] },
    { content: "work", toolCalls: [call("t2", "noop")] },
    { content: "final", toolCalls: [] },
  ], requests);
  const result = await runAgentLoop({
    model,
    tools: [tool("noop", async () => ({ content: "ok" }))],
    messages: [userMessage("build it")],
    maxRounds: 3,
  });
  assert.equal(result.terminalReason, "completed");
  assert.equal(result.reply, "workworkfinal");
  const notice = requests[1]?.messages.find((message) => message.role === "system" && String(message.content).includes("Budget notice"));
  assert.ok(notice, "the penultimate round should carry a budget notice");
  assert.match(String(notice.content), /2 model round\(s\) remain/);
  assert.match(String(notice.content), /Do not start new work/);
});

test("a repeated call with the same result stops as no progress", async () => {
  // The 2026-11-19 turn polled get_run_status eight times for a queued run.
  // Every call returned the same projection, so the turn was only stopped by
  // the provider gateway — which recorded its stop as a completed reply.
  // 2026-11-19 的回合对一个排队中的 Run 轮询了八次 get_run_status，每次都返回同一投影；
  // 只有 Provider 网关拦下了它，而那次停止被记成了一条完成的回复。
  const responses: Scripted[] = Array.from({ length: 8 }, (_, index) => ({
    content: "checking",
    toolCalls: [call(`poll-${index}`, "poll", { runId: "run-1" })],
  }));
  responses.push({ content: "done", toolCalls: [] });
  const requests: AgentModelRequest[] = [];
  const result = await runAgentLoop({
    model: scriptedModel(responses, requests),
    tools: [tool("poll", async () => ({ content: "Run run-1: running" }), true)],
    messages: [userMessage("wait for it")],
  });
  assert.equal(result.terminalReason, "no_progress");
  assert.equal(result.rounds, 5);
  assert.equal(result.toolCalls, 5);
  assert.equal(requests.length, 5, "the sixth identical call is never sent");
  assert.match(result.error ?? "", /poll 5 times with the same/);
});

test("a repeated call is warned at three, and a later answer completes", async () => {
  const requests: AgentModelRequest[] = [];
  const model = scriptedModel([
    { content: "checking", toolCalls: [call("p1", "poll", { runId: "run-1" })] },
    { content: "checking", toolCalls: [call("p2", "poll", { runId: "run-1" })] },
    { content: "checking", toolCalls: [call("p3", "poll", { runId: "run-1" })] },
    { content: "It is still running; I will report it and stop.", toolCalls: [] },
  ], requests);
  const result = await runAgentLoop({
    model,
    tools: [tool("poll", async () => ({ content: "Run run-1: running" }), true)],
    messages: [userMessage("wait for it")],
  });
  assert.equal(result.terminalReason, "completed");
  assert.equal(result.rounds, 4);
  const warned = requests[3]?.messages.some((message) => message.role === "system" && String(message.content).includes("No progress"));
  assert.equal(warned, true, "the model gets one round to change approach or answer");
});

test("the same call with a changing result is progress, not a loop", async () => {
  let polls = 0;
  const responses: Scripted[] = Array.from({ length: 6 }, (_, index) => ({
    content: "checking",
    toolCalls: [call(`p${index}`, "poll", { runId: "run-1" })],
  }));
  responses.push({ content: "done", toolCalls: [] });
  const result = await runAgentLoop({
    model: scriptedModel(responses),
    tools: [tool("poll", async () => ({ content: `Run run-1: step ${++polls}` }), true)],
    messages: [userMessage("wait for it")],
  });
  assert.equal(result.terminalReason, "completed");
  assert.equal(result.toolCalls, 6);
  assert.equal(polls, 6);
});

test("a changed argument is a different call identity; four repeats still complete", async () => {
  // A and B are different identities; A appears four times, below the stop
  // threshold. The old adjacent-batch rule called this a reset; the guard now
  // counts each identity, so a fifth A would stop the turn (covered by the
  // alternating-pair case below).
  // A 与 B 是不同身份；A 出现四次，低于停止阈值。旧的相邻批次规则把这当作重置；守卫现在按
  // 身份计数，因此第五次 A 会停下（下面的交替用例覆盖了这一点）。
  const responses: Scripted[] = [
    { content: "checking", toolCalls: [call("a1", "poll", { runId: "run-1" })] },
    { content: "checking", toolCalls: [call("a2", "poll", { runId: "run-1" })] },
    { content: "checking", toolCalls: [call("b1", "poll", { runId: "run-2" })] },
    { content: "checking", toolCalls: [call("a3", "poll", { runId: "run-1" })] },
    { content: "checking", toolCalls: [call("a4", "poll", { runId: "run-1" })] },
    { content: "done", toolCalls: [] },
  ];
  const result = await runAgentLoop({
    model: scriptedModel(responses),
    tools: [tool("poll", async () => ({ content: "running" }), true)],
    messages: [userMessage("wait for it")],
  });
  assert.equal(result.terminalReason, "completed");
  assert.equal(result.toolCalls, 5);
});

test("an alternating pair of identical polls stops at the fifth repeat", async () => {
  // Two constant runs polled alternately: no adjacent batch ever matches, so
  // the old guard completed. The per-call counts still see A five times.
  // 两个结果不变的 Run 交替轮询：没有任何相邻批次相同，旧守卫会正常完成；按调用计数仍会看到
  // A 出现五次。
  const responses: Scripted[] = Array.from({ length: 9 }, (_, index) => ({
    content: "checking",
    toolCalls: [call(`p${index}`, "poll", { runId: index % 2 === 0 ? "run-1" : "run-2" })],
  }));
  responses.push({ content: "done", toolCalls: [] });
  const requests: AgentModelRequest[] = [];
  const result = await runAgentLoop({
    model: scriptedModel(responses, requests),
    tools: [tool("poll", async (args) => ({ content: `Run ${String(args.runId)}: running` }), true)],
    messages: [userMessage("wait for both")],
  });
  assert.equal(result.terminalReason, "no_progress");
  assert.equal(result.rounds, 9);
  assert.equal(requests.length, 9, "the tenth request is never sent");
  assert.match(result.error ?? "", /poll 5 times/);
  const warned = requests[5]?.messages.some(
    (message) => message.role === "system" && String(message.content).includes("No progress"),
  );
  assert.equal(warned, true, "the warning lands after the third A");
});

test("a changing sibling call does not mask an identical poll", async () => {
  // get_run_status is parallel-safe, so it can share a batch with a read whose
  // result changes. That sibling says nothing about the poll; the poll's own
  // identity still reaches five.
  // get_run_status 可以并行，因此会与一个结果变化的读取同批。兄弟调用与轮询无关；轮询自己的
  // 身份仍会出现五次。
  let ticks = 0;
  const responses: Scripted[] = Array.from({ length: 8 }, (_, index) => ({
    content: "checking",
    toolCalls: [
      call(`poll-${index}`, "poll", { runId: "run-1" }),
      call(`tick-${index}`, "tick", {}),
    ],
  }));
  responses.push({ content: "done", toolCalls: [] });
  const requests: AgentModelRequest[] = [];
  const result = await runAgentLoop({
    model: scriptedModel(responses, requests),
    tools: [
      tool("poll", async () => ({ content: "Run run-1: running" }), true),
      tool("tick", async () => ({ content: `tick ${++ticks}` }), true),
    ],
    messages: [userMessage("wait for it")],
  });
  assert.equal(result.terminalReason, "no_progress");
  assert.equal(result.rounds, 5);
  assert.equal(result.toolCalls, 10);
  assert.equal(requests.length, 5, "the sixth batch is never sent");
  assert.match(result.error ?? "", /poll 5 times/);
});

test("reordered JSON keys are the same call", async () => {
  const responses: Scripted[] = Array.from({ length: 6 }, (_, index) => ({
    content: "checking",
    toolCalls: [{
      id: `p${index}`,
      name: "poll",
      arguments: index % 2 === 0 ? '{"runId":"run-1","verbose":true}' : '{"verbose":true,"runId":"run-1"}',
    }],
  }));
  responses.push({ content: "done", toolCalls: [] });
  const result = await runAgentLoop({
    model: scriptedModel(responses),
    tools: [tool("poll", async () => ({ content: "running" }), true)],
    messages: [userMessage("wait for it")],
  });
  assert.equal(result.terminalReason, "no_progress");
});

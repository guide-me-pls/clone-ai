import assert from "node:assert/strict";
import test from "node:test";

import {
  isRetryableModelError,
  runAgentLoop,
  toProviderToolName,
  truncateResult,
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

/**
 * The promise, or an error saying what did not happen when the deadline
 * passes. A dispatch that never starts then fails the test instead of
 * leaving it waiting forever; the deadline is far longer than a dispatch
 * needs even on a loaded machine.
 * 返回这个 Promise 的结果；过了期限则报错说明什么事没有发生。永远不会开始的派发会让测试失败，
 * 而不是无限等待；这个期限远长于一次派发即使在高负载机器上所需的时间。
 */
async function within<T>(promise: Promise<T>, what: string, ms = 30_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} within ${ms} ms`)), ms);
    })]);
  } finally {
    clearTimeout(timer);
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

test("the loop preserves the provider's measured first-token latency", async () => {
  const events: AgentLoopEvent[] = [];
  const model: AgentModel = {
    async complete() {
      return {
        content: "hello",
        toolCalls: [],
        firstTokenMs: 137,
        usage: { totalTokens: 12, modelCalls: 1 },
      };
    },
  };
  const result = await runAgentLoop({
    model,
    tools: [],
    messages: [userMessage("hi")],
    onEvent: (event) => { events.push(event); },
  });
  assert.equal(result.firstTokenMs, 137);
  const completed = events.find((event) => event.type === "model_call_completed");
  assert.equal(completed?.type === "model_call_completed" ? completed.firstTokenMs : undefined, 137);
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
    // The wait for the abort is bounded: a tool that is never told about the
    // abort fails the test instead of leaving it waiting forever.
    // 对中止的等待有期限：永远等不到中止通知的工具会让测试失败，而不是无限等待。
    await within(new Promise<never>((_resolve, reject) => {
      context.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    }), "the tool was never told that the turn was aborted");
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

test("queued owner follow-ups are appended before the next model call", async () => {
  const requests: AgentModelRequest[] = [];
  let drained = false;
  const result = await runAgentLoop({
    model: scriptedModel([{ content: "done", toolCalls: [] }], requests),
    tools: [],
    messages: [userMessage("start")],
    drainQueuedInput: () => {
      if (drained) return [];
      drained = true;
      return ["use the staging bucket instead"];
    },
  });
  assert.equal(result.terminalReason, "completed");
  assert.ok(requests[0]!.messages.some((message) =>
    message.role === "user" && message.content === "use the staging bucket instead"));
});

test("a follow-up that arrives during the final answer gets one more model boundary", async () => {
  const requests: AgentModelRequest[] = [];
  let calls = 0;
  let drains = 0;
  const result = await runAgentLoop({
    model: {
      async complete(request) {
        requests.push(request);
        calls += 1;
        return { content: calls === 1 ? "old answer" : "corrected answer", toolCalls: [] };
      },
    },
    tools: [],
    messages: [userMessage("start")],
    drainQueuedInput: () => {
      drains += 1;
      return drains === 2 ? ["actually use the staging bucket"] : [];
    },
  });
  assert.equal(result.terminalReason, "completed");
  assert.equal(result.reply, "corrected answer");
  assert.ok(requests[1]!.messages.some((message) =>
    message.role === "user" && message.content === "actually use the staging bucket"));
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

test("a no-progress stop still asks for a final report when finalAnswerOnNoProgress is on", async () => {
  // The doc_translate refactor replay ended a 1 h 52 min turn with a 0-byte
  // reply after the repeat guard fired. The Main Agent enables this option so
  // the owner still receives what was completed and what was not.
  // doc_translate 重构回放中，重复守卫触发后一个 1 小时 52 分钟的回合以 0 字节回复结束。
  // 主 Agent 开启此选项，使所有者仍能收到完成了什么、没完成什么。
  const responses: Scripted[] = Array.from({ length: 5 }, (_, index) => ({
    content: "checking",
    toolCalls: [call(`poll-${index}`, "poll", { runId: "run-1" })],
  }));
  responses.push({ content: "已写入 13 个文件；计划在第二步失败，剩余步骤未执行。", toolCalls: [] });
  const requests: AgentModelRequest[] = [];
  const result = await runAgentLoop({
    model: scriptedModel(responses, requests),
    tools: [tool("poll", async () => ({ content: "Run run-1: running" }), true)],
    messages: [userMessage("finish the refactor")],
    finalAnswerOnNoProgress: true,
  });
  assert.equal(result.terminalReason, "completed");
  assert.equal(result.toolCalls, 5);
  assert.equal(requests.length, 6, "one final no-tools request follows the fifth identical call");
  assert.deepEqual(requests[5]?.tools, [], "the final request offers no tools");
  assert.equal(result.reply, "已写入 13 个文件；计划在第二步失败，剩余步骤未执行。");
  assert.match(String(requests[5]?.messages.at(-1)?.content), /tools are no longer available/);
});

test("a compaction resets the repeated-call count so a re-read after summarising is not a loop", async () => {
  // In the doc_translate replay the transcript was compacted four times; after
  // the first one the user message was gone, the agent re-read TASK_SPEC.md,
  // and the fifth identical read stopped the turn. A read after compaction is
  // a re-read of summarised content, not a stuck loop.
  // doc_translate 回放中转录被压缩了四次；第一次之后用户消息消失，Agent 重读 TASK_SPEC.md，
  // 第五次相同读取停下了回合。压缩后的读取是对被摘要内容的合法重读，不是卡死的循环。
  const requests: AgentModelRequest[] = [];
  let compactions = 0;
  let compacted = false;
  const model = scriptedModel([
    { content: null, toolCalls: [call("r1", "read", { path: "a" })] },
    { content: null, toolCalls: [call("r2", "read", { path: "a" })] },
    { content: null, toolCalls: [call("r3", "read", { path: "a" })] },
    { content: null, toolCalls: [call("r4", "read", { path: "a" })] },
    { content: null, toolCalls: [call("r5", "read", { path: "a" })] },
    { content: "Done after re-reading.", toolCalls: [] },
  ], requests);
  const result = await runAgentLoop({
    model,
    tools: [tool("read", async () => ({ content: "same content" }), true)],
    messages: [userMessage("finish the task")],
    // Compaction fires once, after the third identical read.
    // 压缩在第三次相同读取之后触发一次。
    estimateTokens: () => (requests.length === 3 && !compacted ? 100 : 1),
    compactThresholdTokens: 50,
    compact: async (messages) => {
      compactions += 1;
      compacted = true;
      return [messages[0]!, userMessage("summary of earlier reads")];
    },
  });
  assert.equal(compactions, 1);
  assert.equal(result.terminalReason, "completed");
  assert.equal(result.reply, "Done after re-reading.");
  assert.equal(requests.length, 6, "the turn survives the fifth identical read after compaction");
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

test("the same call with a changing result is still the same call being repeated", async () => {
  // The identity is tool name + arguments; a poll whose answer keeps changing
  // is still one tool call being issued over and over.
  // 身份是 工具名 + 参数；返回值一直在变的轮询仍然是同一个调用在反复发出。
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
  assert.equal(result.terminalReason, "no_progress");
  assert.equal(result.toolCalls, 5);
  assert.equal(polls, 5);
  assert.match(result.error ?? "", /poll 5 times with the same arguments/);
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

test("a tool name the provider cannot spell gets one it can, without losing its identity", () => {
  assert.equal(toProviderToolName("read_file"), "read_file", "a name the provider already accepts is kept");
  assert.match(toProviderToolName("Skill(release-notes)"), /^Skill_release-notes_[0-9a-z]{1,6}$/);
  // A name with nothing the provider accepts still gets a stem, and two such
  // names do not collapse into one tool.
  // 完全没有 Provider 可接受字符的名字仍然有词干，两个这样的名字不会合并成同一个工具。
  const notes = toProviderToolName("笔记");
  const docs = toProviderToolName("文档");
  assert.match(notes, /^tool_[0-9a-z]{1,6}$/);
  assert.match(docs, /^tool_[0-9a-z]{1,6}$/);
  assert.notEqual(notes, docs);
  // The mapping is stable, so a call the model makes maps back to the tool.
  // 映射是稳定的，因此模型发起的调用能映射回原来的工具。
  assert.equal(toProviderToolName("笔记"), notes);
});

test("a capped turn's events say what bounded it and what each model call cost", async () => {
  // The events are what the journal and the timeline read. The turn announces
  // its cap, reports the usage of every model call that has one, and reports
  // the round budget once the last round is over, not before it.
  // 事件是 Journal 与时间线读取的内容。回合说明自己的上限，报告每次有用量数据的模型调用的用量，
  // 并在最后一轮结束之后（而不是之前）报告轮次预算。
  const events: AgentLoopEvent[] = [];
  const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15, modelCalls: 1 };
  const model = scriptedModel([
    { content: null, toolCalls: [call("t1", "noop")], usage },
    { content: null, toolCalls: [call("t2", "noop")] },
  ]);
  const result = await runAgentLoop({
    model,
    tools: [tool("noop", async () => ({ content: "ok" }))],
    messages: [userMessage("keep going")],
    maxRounds: 2,
    onEvent: (event) => { events.push(event); },
  });
  assert.equal(result.terminalReason, "max_turns");
  assert.equal(result.rounds, 2);
  assert.deepEqual(events.map((event) => event.type), [
    "turn_started", "model_call_started", "model_call_completed", "tool_started", "tool_decision", "tool_completed",
    "model_call_started", "model_call_completed", "tool_started", "tool_decision", "tool_completed",
    "budget_exhausted", "turn_failed",
  ]);
  assert.deepEqual(events[0], { type: "turn_started", maxRounds: 2 });
  assert.deepEqual(events[2], { type: "model_call_completed", round: 0, usage, toolCalls: 1 });
  // A call without usage reports none, rather than a usage that is not one.
  // 没有用量数据的调用不报告用量，而不是报告一个不是用量的东西。
  assert.deepEqual(events[7], { type: "model_call_completed", round: 1, toolCalls: 1 });
  assert.deepEqual(events[11], { type: "budget_exhausted", kind: "rounds", limit: 2 });
  assert.deepEqual(events[12], { type: "turn_failed", reason: "max_turns", error: "The agent reached its 2-round limit without a final answer." });
});

test("an uncapped turn announces no cap, and an empty answer is a turn that ended, not one that failed", async () => {
  const events: AgentLoopEvent[] = [];
  const result = await runAgentLoop({
    model: scriptedModel([{ content: "", toolCalls: [] }]),
    tools: [],
    messages: [userMessage("hi")],
    onEvent: (event) => { events.push(event); },
  });
  assert.equal(result.terminalReason, "empty_response");
  assert.deepEqual(events[0], { type: "turn_started" });
  assert.deepEqual(events.at(-1), { type: "turn_completed", reason: "empty_response", replyLength: 0 });
});

test("the wrap-up notice is given once, two rounds before the cap", async () => {
  const model = scriptedModel([
    { content: "work", toolCalls: [call("t1", "noop")] },
    { content: "work", toolCalls: [call("t2", "noop")] },
    { content: "final", toolCalls: [] },
  ]);
  const result = await runAgentLoop({
    model,
    tools: [tool("noop", async () => ({ content: "ok" }))],
    messages: [userMessage("build it")],
    maxRounds: 3,
  });

  assert.equal(result.terminalReason, "completed");
  const messages = result.messages;
  const notice = messages.findIndex((message) => message.role === "system" && String(message.content).includes("Budget notice"));
  // The model's first request is made before anything is pushed after it, so
  // the transcript's order is the order the model saw.
  // 模型的第一次请求发生在任何后续内容被加入之前，所以转录的顺序就是模型看到的顺序。
  const firstResult = messages.findIndex((message) => message.role === "tool");
  assert.ok(notice > firstResult, "with three rounds left there is nothing to warn about");
  assert.match(String(messages[notice]?.content), /only 2 model round\(s\) remain/);
  // One notice is enough: the last round goes to the answer, not to reading
  // the same warning again.
  // 一次提示就够：最后一轮用来回答，而不是再读一遍同样的警告。
  assert.equal(messages.filter((message) => message.role === "system" && String(message.content).includes("Budget notice")).length, 1);
});

test("a turn that reaches its token budget exactly runs no more tools", async () => {
  // The budget is inclusive: a call that lands on it has spent it. The tools
  // it asked for are skipped and still get results, so the transcript stays
  // paired.
  // 预算是包含边界的：恰好落在上限上的调用已经把它花完。它请求的工具被跳过，但仍得到结果，
  // 使转录保持配对。
  let executed = 0;
  const events: AgentLoopEvent[] = [];
  const requests: AgentModelRequest[] = [];
  const model = scriptedModel([
    { content: null, toolCalls: [call("a", "one"), call("b", "one")], usage: { inputTokens: 60, outputTokens: 40, totalTokens: 100, modelCalls: 1 } },
    { content: "never requested", toolCalls: [] },
  ], requests);
  const result = await runAgentLoop({
    model,
    tools: [tool("one", async () => { executed += 1; return { content: "one" }; }, true)],
    messages: [userMessage("run")],
    maxTotalTokens: 100,
    onEvent: (event) => { events.push(event); },
  });

  assert.equal(result.terminalReason, "budget_exhausted");
  assert.equal(requests.length, 1, "the model is not asked again once the budget is spent");
  assert.equal(executed, 0, "the calls are skipped, not run");
  assert.deepEqual(result.messages.filter((message) => message.role === "tool").map((message) => message.content), [
    "Tool call skipped: the turn reached its token budget.",
    "Tool call skipped: the turn reached its token budget.",
  ]);
  assert.match(result.error ?? "", /100-token budget/);
  assert.deepEqual(events.filter((event) => event.type === "budget_exhausted"), [{ type: "budget_exhausted", kind: "tokens", limit: 100 }]);
});

test("when the last batch hits the tool-call budget, the turn ends as budget_exhausted", async () => {
  // The repeated-call guard does not get the last word. A batch that spent the
  // budget closes the turn as budget_exhausted, whatever it repeated.
  // 重复调用守卫不做最后的发言。花光预算的一批调用把回合结束为 budget_exhausted，无论它重复了什么。
  let executed = 0;
  const events: AgentLoopEvent[] = [];
  const model = scriptedModel([
    { content: null, toolCalls: [call("a1", "same")] },
    { content: null, toolCalls: [call("a2", "same")] },
    { content: null, toolCalls: [call("a3", "same")] },
    { content: null, toolCalls: [call("a4", "same")] },
    { content: null, toolCalls: [call("a5", "same"), call("a6", "same")] },
    { content: "Done.", toolCalls: [] },
  ]);
  const result = await runAgentLoop({
    model,
    tools: [tool("same", async () => { executed += 1; return { content: "same result" }; }, true)],
    messages: [userMessage("run")],
    maxToolCalls: 5,
    onEvent: (event) => { events.push(event); },
  });

  assert.equal(result.terminalReason, "budget_exhausted");
  assert.equal(executed, 5);
  assert.equal(events.filter((event) => event.type === "no_progress").length, 0);
  assert.deepEqual(events.filter((event) => event.type === "budget_exhausted"), [{ type: "budget_exhausted", kind: "tool_calls", limit: 5 }]);
  assert.match(result.error ?? "", /5-tool-call budget/);
});

test("a turn aborted before its tool calls run reports the cancellation, and nothing else", async () => {
  // Five identical calls were about to run when the owner stopped the turn.
  // They were never executed, so they are not "no progress": the turn is
  // cancelled, and every call still gets a result so the transcript stays paired.
  // 所有者停止回合时，五个相同的调用正要执行。它们从未执行，因此不算"没有进展"：回合是被取消的，
  // 每个调用仍得到结果，使转录保持配对。
  const controller = new AbortController();
  let executed = 0;
  const calls = Array.from({ length: 5 }, (_, index) => call(`t${index}`, "same"));
  const model = scriptedModel([
    () => {
      controller.abort();
      return { content: null, toolCalls: calls };
    },
  ]);
  const result = await runAgentLoop({
    model,
    tools: [tool("same", async () => { executed += 1; return { content: "same result" }; }, true)],
    messages: [userMessage("run")],
    signal: controller.signal,
  });

  assert.equal(result.terminalReason, "aborted");
  assert.equal(executed, 0);
  assert.deepEqual(result.messages.filter((message) => message.role === "tool").map((message) => message.content), calls.map(() => "Tool call not executed: the turn was cancelled."));
});

test("the no-progress stop names the first call that reached the limit", async () => {
  // Two tools loop together. The one the model asked for first is the one the
  // owner is told about.
  // 两个工具一起循环。所有者被告知的是模型先请求的那一个。
  const events: AgentLoopEvent[] = [];
  const model = scriptedModel([() => ({ content: null, toolCalls: [call("a", "first"), call("b", "second")] })]);
  const result = await runAgentLoop({
    model,
    tools: [tool("first", async () => ({ content: "same" }), true), tool("second", async () => ({ content: "same" }), true)],
    messages: [userMessage("loop")],
    onEvent: (event) => { events.push(event); },
  });

  assert.equal(result.terminalReason, "no_progress");
  assert.match(result.error ?? "", /The agent called first 5 times/);
  assert.deepEqual(events.find((event) => event.type === "no_progress"), { type: "no_progress", tool: "first", repeats: 5 });
});

test("what the loop reports about one tool call says exactly what happened to it", async () => {
  // The tool_completed event is what the journal and the timeline read. Each
  // way a call can end has its own signature, and the decision that led there
  // is reported the same way. Calls that run together finish in their own
  // order, so everything is read by tool name.
  // tool_completed 事件是 Journal 与时间线读取的内容。调用每一种结束方式都有自己的特征，通向
  // 它的决定也以同样的方式报告。一起运行的调用各有各的完成顺序，因此都按工具名读取。
  const events: AgentLoopEvent[] = [];
  const model = scriptedModel([
    {
      content: null,
      toolCalls: [
        call("missing", "missing"),
        { id: "bad-args", name: "known", arguments: "42" },
        call("refused", "refused"),
        call("reasoned", "reasoned"),
        call("plain", "plain"),
        call("failing", "failing"),
        call("throwing", "throwing"),
        call("big", "big"),
      ],
    },
    { content: "Done.", toolCalls: [] },
  ]);
  const never = async (): Promise<never> => { throw new Error("must not run"); };
  const result = await runAgentLoop({
    model,
    tools: [
      tool("known", never),
      tool("refused", never),
      tool("reasoned", async () => ({ content: "ran" })),
      tool("plain", async () => ({ content: "ran" })),
      tool("failing", async () => ({ content: "the file is not there", isError: true })),
      tool("throwing", async () => { throw new Error("disk gone"); }),
      tool("big", async () => ({ content: "x".repeat(9_000) })),
    ],
    messages: [userMessage("run")],
    authorize: (request) => request.call.name === "refused"
      ? { behavior: "deny", reason: "not allowed" }
      : request.call.name === "reasoned" ? { behavior: "ask", reason: "external effect" } : { behavior: "allow" },
    requestApproval: () => true,
    toolResultBudget: { perResultChars: 1_000 },
    onEvent: (event) => { events.push(event); },
  });

  assert.equal(result.terminalReason, "completed");
  const completed = Object.fromEntries(events.flatMap((event) => event.type !== "tool_completed" ? [] : [[
    event.tool,
    { isError: event.isError, truncated: event.truncated, ...(event.denied === undefined ? {} : { denied: event.denied }) },
  ]]));
  assert.deepEqual(completed, {
    missing: { isError: true, truncated: false },
    known: { isError: true, truncated: false },
    refused: { isError: true, truncated: false, denied: true },
    reasoned: { isError: false, truncated: false },
    plain: { isError: false, truncated: false },
    failing: { isError: true, truncated: false },
    // A tool that threw failed; it was not refused.
    // 抛错的工具是失败，不是被拒绝。
    throwing: { isError: true, truncated: false },
    big: { isError: false, truncated: true },
  });
  // An approved ask is reported with why it was allowed; a plain allow has
  // nothing to explain. A call that never reached a decision (no such tool,
  // unusable arguments) has no decision event.
  // 获批的询问连同获批的原因一起报告；普通的允许无需解释。从未走到决定的调用（没有这个工具、
  // 参数不可用）没有决定事件。
  const decisions = Object.fromEntries(events.flatMap((event) => event.type !== "tool_decision" ? [] : [[
    event.tool,
    event.behavior === "deny"
      ? { behavior: event.behavior, reason: event.reason }
      : { behavior: event.behavior, ...(event.reason === undefined ? {} : { reason: event.reason }) },
  ]]));
  assert.deepEqual(decisions, {
    refused: { behavior: "deny", reason: "not allowed" },
    reasoned: { behavior: "allow", reason: "Approved: external effect" },
    plain: { behavior: "allow" },
    failing: { behavior: "allow" },
    throwing: { behavior: "allow" },
    big: { behavior: "allow" },
  });
  assert.match(String(result.messages.find((message) => message.toolCallId === "bad-args")?.content), /must be a JSON object, not number/);
  assert.match(String(result.messages.find((message) => message.toolCallId === "throwing")?.content), /Tool throwing failed: disk gone/);
});

test("a tool call is handed a live signal while the turn is not aborted", async () => {
  // The signal a tool gets is how it learns that the owner stopped the turn.
  // It must be live until then: an aborted one makes a careful tool give up
  // on work the owner is still waiting for.
  // 工具拿到的 signal 是它得知所有者停止回合的途径。在此之前它必须是活的：已被中止的 signal
  // 会让谨慎的工具放弃所有者仍在等待的工作。
  const controller = new AbortController();
  const seen: boolean[] = [];
  const model = scriptedModel([
    { content: null, toolCalls: [call("t1", "probe")] },
    { content: null, toolCalls: [call("t2", "probe")] },
    { content: "done", toolCalls: [] },
  ]);
  const result = await runAgentLoop({
    model,
    tools: [tool("probe", async (_args, context) => { seen.push(context.signal.aborted); return { content: "ok" }; })],
    messages: [userMessage("run")],
    signal: controller.signal,
  });

  assert.equal(result.terminalReason, "completed");
  assert.deepEqual(seen, [false, false]);
});

test("an approval check that fails refuses the call", async () => {
  // A check that could not answer has not granted anything.
  // 无法回答的检查没有批准任何东西。
  let executed = 0;
  const model = scriptedModel([
    { content: null, toolCalls: [call("t", "send")] },
    { content: "Done.", toolCalls: [] },
  ]);
  const result = await runAgentLoop({
    model,
    tools: [tool("send", async () => { executed += 1; return { content: "sent" }; })],
    messages: [userMessage("send")],
    authorize: () => ({ behavior: "ask", reason: "external effect" }),
    requestApproval: () => { throw new Error("the approval service is down"); },
  });

  assert.equal(result.terminalReason, "completed");
  assert.equal(executed, 0);
  assert.match(String(result.messages.find((message) => message.role === "tool")?.content), /Approval was not granted/);
});

test("the round's tool results are left alone at the budget, and the short ones are cut last", async () => {
  const run = async (first: string, second: string): Promise<string[]> => {
    const model = scriptedModel([
      { content: null, toolCalls: [call("a", "first"), call("b", "second")] },
      { content: "Done.", toolCalls: [] },
    ]);
    const result = await runAgentLoop({
      model,
      tools: [tool("first", async () => ({ content: first }), true), tool("second", async () => ({ content: second }), true)],
      messages: [userMessage("run")],
      toolResultBudget: { totalChars: 1_000 },
    });
    return result.messages.filter((message) => message.role === "tool").map((message) => String(message.content));
  };

  // Exactly at the budget, nothing is cut.
  // 恰好在预算上，什么都不裁。
  assert.deepEqual(await run("a".repeat(500), "b".repeat(500)), ["a".repeat(500), "b".repeat(500)]);
  // Over it, a result of 240 characters or fewer is kept whole and the longer
  // one pays: the cut keeps the head and the tail of what is cut.
  // 超过预算时，240 字符以内（含）的结果保持完整，由更长的那个承担：裁剪保留被裁内容的头与尾。
  const [first, second] = await run("a".repeat(240), "b".repeat(900));
  assert.equal(first, "a".repeat(240));
  // 40 more than the excess go, so that the marker itself fits the budget.
  // 比超出部分再多裁 40 个字符，使标记本身也放得进预算。
  assert.equal(second, `${"b".repeat(340)}\n... [220 characters truncated] ...\n${"b".repeat(340)}`);
  assert.equal(second.length <= 1_000, true);
});

test("a result is cut only past its limit", () => {
  const atLimit = "x".repeat(1_000);
  assert.deepEqual(truncateResult(atLimit, 1_000), { content: atLimit, truncated: false });
  assert.deepEqual(truncateResult("short", 1_000), { content: "short", truncated: false });
  // Past the limit the head and the tail survive and the middle is named.
  // 超过上限时头与尾保留，中间被点名。
  assert.deepEqual(truncateResult(`${"a".repeat(480)}${"b".repeat(530)}`, 1_000), {
    content: `${"a".repeat(480)}\n... [50 characters truncated] ...\n${"b".repeat(480)}`,
    truncated: true,
  });
});

/** The tool-result characters one request carries. 一次请求携带的工具结果字符数。 */
function toolResultChars(messages: readonly AgentMessage[]): number {
  return messages
    .filter((message) => message.role === "tool")
    .reduce((sum, message) => sum + (typeof message.content === "string" ? message.content.length : 0), 0);
}

test("a transcript budget bounds the tool results of every request, cutting the oldest first", async () => {
  // In the Workspace-Bench pilot one worker step grew from 2,061 to 83,612
  // tokens over 31 calls: the round budget sees one batch, so every read
  // stayed in each later request. Twelve rounds of one 8,000-character read
  // stand in for that step.
  // Workspace-Bench 试点中一个 Worker 步骤在 31 次调用里从 2,061 增长到 83,612 token：回合预算只看
  // 一组调用，于是每次读取都留在之后的每个请求里。这里用十二轮、每轮一次 8,000 字符的读取代表
  // 那个步骤。
  const ROUNDS = 12;
  const run = async (transcriptChars: number | undefined): Promise<{ result: Awaited<ReturnType<typeof runAgentLoop>>; sent: number[] }> => {
    // A different letter per round, so a cut can be traced to the round that read it.
    // 每轮用不同的字母，就能把一次裁剪追溯到读它的那一轮。
    const responses: Scripted[] = Array.from({ length: ROUNDS }, (_, round) => (request) => {
      sent.push(toolResultChars(request.messages));
      return { content: null, toolCalls: [call(`t${round}`, "read", { letter: String.fromCharCode(97 + round) })] };
    });
    const sent: number[] = [];
    responses.push((request) => {
      sent.push(toolResultChars(request.messages));
      return { content: "Done.", toolCalls: [] };
    });
    const result = await runAgentLoop({
      model: scriptedModel(responses),
      tools: [tool("read", async (args) => ({ content: String(args.letter).repeat(8_000) }))],
      messages: [{ role: "system", content: "system" }, userMessage("read twelve files")],
      toolResultBudget: { perResultChars: 8_000, totalChars: 32_000, ...(transcriptChars === undefined ? {} : { transcriptChars }) },
    });
    return { result, sent };
  };

  // Without the budget every read stays in every later request.
  // 没有这项预算时，每次读取都留在之后的每个请求里。
  const unbounded = await run(undefined);
  assert.equal(unbounded.sent.at(-1), 96_000);

  const bounded = await run(48_000);
  assert.equal(bounded.result.terminalReason, "completed");
  assert.equal(bounded.result.toolCalls, ROUNDS);
  // Under the budget nothing is touched; from the seventh request on, every
  // request carries at most the budget, where the same step used to grow to
  // 96,000 characters.
  // 在预算之内不做任何改动；从第七次请求起，每次请求携带的工具结果不超过预算，而同一步骤原来会
  // 增长到 96,000 个字符。
  assert.deepEqual(bounded.sent.slice(0, 6), [0, 8_000, 16_000, 24_000, 32_000, 40_000]);
  assert.deepEqual(bounded.sent.slice(6), [48_000, 47_996, 47_996, 47_996, 47_996, 47_997, 47_997]);
  // The last five reads are whole and the first six are stubs: 100 characters
  // of the head and as many of the tail stay, and the marker counts what the
  // tool returned and does not show. The seventh read gave up the rest.
  // 最后五次读取保持完整，前六次是残段：头尾各留 100 个字符，标记计的是工具返回而未显示的
  // 字符数。其余部分由第七次读取让出。
  const results = bounded.result.messages.filter((message) => message.role === "tool");
  assert.deepEqual(
    results.map((message) => String(message.content).length),
    [237, 237, 237, 237, 237, 237, 6_575, 8_000, 8_000, 8_000, 8_000, 8_000],
  );
  assert.equal(results[0]!.content, `${"a".repeat(100)}\n... [7800 characters truncated] ...\n${"a".repeat(100)}`);
  assert.equal(results.at(-1)!.content, "l".repeat(8_000));
});

test("a result that is cut again says how much of the tool's output is missing in all", async () => {
  // Three reads of 800, 800 and 300 characters against a budget of 1,000: the
  // first becomes a stub and the second loses 76 characters; on the next
  // round the second is cut again. A marker that named only the last cut
  // would say 300, and call a result with 424 of its 800 characters shown
  // almost whole.
  // 三次读取，分别为 800、800、300 个字符，预算为 1,000：第一条成为残段，第二条先被裁掉 76 个
  // 字符；下一轮第二条再次被裁。只写明最后一次裁剪的标记会说 300，把一条只剩 424 个字符（原为
  // 800）的结果说成几乎完整。
  const sizes = [800, 800, 300];
  const model = scriptedModel([
    ...sizes.map((size, index) => ({ content: null, toolCalls: [call(`t${index}`, "read", { size })] })),
    { content: "Done.", toolCalls: [] },
  ]);
  const result = await runAgentLoop({
    model,
    tools: [tool("read", async (args) => ({ content: "x".repeat(Number(args.size)) }))],
    messages: [userMessage("read three files")],
    toolResultBudget: { transcriptChars: 1_000 },
  });

  const [, second, third] = result.messages.filter((message) => message.role === "tool");
  // 800 − 424: everything of the tool's output that is not shown.
  // 800 − 424：工具输出中所有没有显示的部分。
  assert.equal(second!.content, `${"x".repeat(212)}\n... [376 characters truncated] ...\n${"x".repeat(212)}`);
  assert.equal(third!.content, "x".repeat(300));
  assert.equal(toolResultChars(result.messages), 996);
});

test("a transcript budget changes only the text of a tool result, never another message, a short result or an image", async () => {
  const image = { type: "image_url" as const, image_url: { url: "data:image/png;base64,AAAA" } };
  const text = { type: "text" as const, text: "x".repeat(800) };
  const first: AgentMessage = { role: "tool", toolCallId: "t0", content: [text, image] };
  const second: AgentMessage = { role: "tool", toolCallId: "t1", content: "y".repeat(800) };
  // A long message that is not a tool result, and a short one that is.
  // 一条不是工具结果的长消息，以及一条很短的工具结果。
  const request = userMessage("u".repeat(2_000));
  const short: AgentMessage = { role: "tool", toolCallId: "s0", content: "n".repeat(230) };
  const given: AgentMessage[] = [{ role: "system", content: "system" }, request, short, first, second];
  const model = scriptedModel([{ content: "Done.", toolCalls: [] }]);
  const result = await runAgentLoop({
    model,
    tools: [],
    messages: given,
    toolResultBudget: { transcriptChars: 1_000 },
  });

  // The caller's messages are not rewritten: a cut result is a new message,
  // and every other message is the object the caller passed.
  // 调用方的消息不被改写：被裁剪的结果是一条新消息，其余每条消息都是调用方传入的那个对象。
  assert.deepEqual(first.content, [text, image]);
  assert.equal(text.text, "x".repeat(800));
  const [system, user, kept, cut, partly] = result.messages;
  assert.equal(user, request);
  // A result of 240 characters or fewer is never cut, so a short answer or
  // error stays whole however far over the budget the transcript is.
  // 240 字符以内（含）的结果从不被裁剪，因此无论对话记录超出预算多少，简短的回答或错误都保持完整。
  assert.equal(kept, short);
  // 200 characters of text stay, and the image is still the result's second part.
  // 保留 200 个字符的文本，图片仍是结果的第二个片段。
  assert.deepEqual(cut, {
    role: "tool",
    toolCallId: "t0",
    content: [{ type: "text", text: `${"x".repeat(100)}\n... [600 characters truncated] ...\n${"x".repeat(100)}` }, image],
  });
  // The newest result gives up only what is still over the budget.
  // 最新的结果只让出仍然超出预算的那部分。
  assert.match(String(partly.content), /^\y{247}\n\.\.\. \[306 characters truncated\] \.\.\.\n\y{247}$/);
  // 230 and 236 and 530: the budget of 1,000 is met, and the base64 image is not counted.
  // 230 加 236 加 530：满足 1,000 的预算，而 base64 图片不计数。
  assert.equal(result.messages.filter((message) => message.role === "tool").reduce((sum, message) => sum + messageTextLength(message), 0), 996);
});

/** The text of one message: its string content, or the text of its parts. 一条消息的文本：字符串内容，或各片段中的文字。 */
function messageTextLength(message: AgentMessage): number {
  if (typeof message.content === "string") return message.content.length;
  return Array.isArray(message.content)
    ? message.content.reduce((sum, part) => sum + (part.type === "text" ? part.text.length : 0), 0)
    : 0;
}

test("a marker that came from the tool's own output is not counted as missing text", async () => {
  // A worker that reads this repository's own test files gets their marker
  // lines back as text. Only a marker where a cut leaves one, at the exact
  // middle of the text, says what is missing.
  // 读取本仓库自己测试文件的 Worker 会把其中的标记行当作文本读回来。只有在裁剪留下的位置
  // （文本的正中间）的标记，才说明缺了多少。
  const own = `${"x".repeat(400)}\n... [50 characters truncated] ...\n${"x".repeat(433)}`;
  const result = await runAgentLoop({
    model: scriptedModel([{ content: "Done.", toolCalls: [] }]),
    tools: [],
    messages: [{ role: "tool", toolCallId: "r0", content: own }],
    toolResultBudget: { transcriptChars: 600 },
  });

  // The tool returned 868 characters and 560 are shown: 308 are missing, not 358.
  // 工具返回了 868 个字符，显示了 560 个：缺 308 个，而不是 358 个。
  assert.equal(result.messages[0]!.content, `${"x".repeat(280)}\n... [308 characters truncated] ...\n${"x".repeat(280)}`);
});

test("a retryable failure is recognised by its kind, not only by its words", () => {
  assert.equal(isRetryableModelError(Object.assign(new Error("The operation was aborted"), { name: "TimeoutError" })), true, "a timeout is named, and its message need not say so");
  assert.equal(isRetryableModelError(new DOMException("cancelled", "AbortError")), false, "an abort is final");
  // The server-error range starts at 500.
  // 服务端错误的区间从 500 开始。
  for (const status of [408, 409, 429, 500, 503]) {
    assert.equal(isRetryableModelError(Object.assign(new Error("HTTP error"), { status })), true, `${status} must be retried`);
  }
  for (const status of [400, 401, 404, 499]) {
    assert.equal(isRetryableModelError(Object.assign(new Error("HTTP error"), { status })), false, `${status} must not be retried`);
  }
});

test("a retry waits its backoff, and a turn out of attempts does not wait again", async (t) => {
  // The backoff clock is driven by hand, so the test does not depend on how
  // busy the machine is.
  // 退避时钟由手工驱动，因此测试不取决于机器有多忙。
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const flushed = async (): Promise<void> => {
    for (let index = 0; index < 4; index += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  let attempts = 0;
  const model: AgentModel = {
    async complete() {
      attempts += 1;
      throw Object.assign(new Error("rate limited"), { status: 429 });
    },
  };
  let settled = false;
  const running = runAgentLoop({
    model,
    tools: [],
    messages: [userMessage("hi")],
    signal: new AbortController().signal,
    retry: { maxAttempts: 2, baseDelayMs: 200 },
  }).then((result) => { settled = true; return result; });

  await flushed();
  assert.equal(attempts, 1, "the first failure is followed by a wait, not by a second call at once");
  t.mock.timers.tick(200);
  await flushed();
  assert.equal(attempts, 2);
  // The second failure used up the attempts: the turn fails now, without a
  // third wait that nothing would follow.
  // 第二次失败用尽了尝试次数：回合现在就失败，不会再有一次之后什么都没有的等待。
  assert.equal(settled, true, "a turn out of attempts fails without another backoff");
  const result = await running;
  assert.equal(result.terminalReason, "model_error");
  assert.equal(attempts, 2);
});

test("compaction runs from the threshold on, and one that removes nothing ends the turn", async () => {
  // Two messages at fifty tokens each sit exactly on the threshold.
  // 两条消息各五十个 token，恰好落在阈值上。
  const run = async (compact: (messages: AgentMessage[]) => Promise<AgentMessage[]>): Promise<{ result: Awaited<ReturnType<typeof runAgentLoop>>; compactions: number; requests: number; sent: number }> => {
    const requests: AgentModelRequest[] = [];
    let compactions = 0;
    const result = await runAgentLoop({
      model: scriptedModel([{ content: "ok", toolCalls: [] }], requests),
      tools: [],
      messages: [userMessage("x"), userMessage("y")],
      estimateTokens: (current) => current.length * 50,
      compactThresholdTokens: 100,
      compact,
      onEvent: (event) => { if (event.type === "compaction") compactions += 1; },
    });
    // The model receives the live array, so what it was sent is read from the
    // transcript minus its own answer.
    // 模型收到的是活数组，所以它收到什么要从转录里减去它自己的回答来读。
    return { result, compactions, requests: requests.length, sent: result.messages.length - 1 };
  };

  // On the threshold the compaction already runs, and one that helps lets the
  // turn go on with the shorter transcript.
  // 在阈值上压缩已经运行；有效的压缩让回合带着更短的转录继续。
  const helped = await run(async (messages) => [messages[0]!]);
  assert.equal(helped.compactions, 1);
  assert.equal(helped.sent, 1);
  assert.equal(helped.result.terminalReason, "completed");
  // One that does not lower the estimate cannot help: the turn ends with a
  // typed reason instead of asking the model.
  // 没有降低估算的压缩帮不上忙：回合以带类型的原因结束，而不是去问模型。
  const stuck = await run(async (messages) => messages);
  assert.equal(stuck.compactions, 1);
  assert.equal(stuck.requests, 0, "the model is not called on a transcript that cannot be made to fit");
  assert.equal(stuck.result.terminalReason, "budget_exhausted");
  assert.match(stuck.result.error ?? "", /Compaction cannot bring the transcript below 100 tokens/);
});

test("arguments that are valid JSON but not an object never run the tool", async () => {
  // parseArguments used to hand the tool whatever JSON parsed. A number or a
  // string is not an input, and running the tool on it means running it on
  // defaults the model never chose.
  // parseArguments 过去把解析出来的任何 JSON 交给工具。数字或字符串不是输入，拿它运行工具
  // 就是按模型从未选过的默认值运行。
  let executed = 0;
  const model = scriptedModel([
    {
      content: null,
      toolCalls: [
        { id: "number", name: "read_file", arguments: "42" },
        { id: "string", name: "read_file", arguments: "\"abc\"" },
        { id: "null", name: "read_file", arguments: "null" },
        { id: "array", name: "read_file", arguments: "[]" },
        call("object", "read_file"),
      ],
    },
    { content: "done", toolCalls: [] },
  ]);
  const result = await runAgentLoop({
    model,
    tools: [tool("read_file", async () => { executed += 1; return { content: "ran" }; })],
    messages: [userMessage("read it")],
  });

  assert.equal(result.terminalReason, "completed");
  assert.equal(executed, 1, "only the call with an object ran");
  assert.deepEqual(result.messages.filter((message) => message.role === "tool").map((message) => String(message.content)), [
    "Tool read_file failed: The tool arguments must be a JSON object, not number.",
    "Tool read_file failed: The tool arguments must be a JSON object, not string.",
    "Tool read_file failed: The tool arguments must be a JSON object, not object.",
    "Tool read_file failed: The tool arguments must be a JSON object, not an array.",
    "ran",
  ]);
});

test("a turn that used exactly its duration budget does not ask the model again", async (t) => {
  // The clock is driven by hand: the model call takes exactly the budget.
  // 时钟由手工驱动：模型调用恰好花掉整个预算。
  t.mock.timers.enable({ apis: ["Date"] });
  const events: AgentLoopEvent[] = [];
  const requests: AgentModelRequest[] = [];
  const model = scriptedModel([
    () => {
      t.mock.timers.tick(1_000);
      return { content: null, toolCalls: [call("t", "noop")] };
    },
    { content: "never requested", toolCalls: [] },
  ], requests);
  const result = await runAgentLoop({
    model,
    tools: [tool("noop", async () => ({ content: "ok" }))],
    messages: [userMessage("run")],
    maxDurationMs: 1_000,
    onEvent: (event) => { events.push(event); },
  });

  assert.equal(result.terminalReason, "budget_exhausted");
  assert.equal(requests.length, 1);
  assert.equal(result.durationMs, 1_000);
  assert.deepEqual(events.filter((event) => event.type === "budget_exhausted"), [{ type: "budget_exhausted", kind: "duration", limit: 1_000 }]);
});

test("without a round limit the model decides when to stop after more than forty rounds", async () => {
  const calls: AgentModelResponse[] = Array.from({ length: 45 }, (_value, index) => ({
    content: null,
    toolCalls: [call(`call-${index}`, "read_note", { index })],
  }));
  calls.push({ content: "All checks complete.", toolCalls: [] });
  const requests: AgentModelRequest[] = [];
  const result = await runAgentLoop({
    model: scriptedModel(calls, requests),
    tools: [tool("read_note", async () => ({ content: "ok" }))],
    messages: [userMessage("finish the long task")],
  });
  assert.equal(result.terminalReason, "completed");
  assert.equal(result.rounds, 46);
  assert.equal(requests.length, 46);
  assert.equal(result.reply, "All checks complete.");
});

test("alternating two visual tabs with changing screens completes without a no-progress stop", async () => {
  // Two tabs A and B: alternating click arguments never reach five occurrences,
  // so the turn completes; the identity is the call arguments, not the screen.
  // 交替切换两个视觉 Tab 时，两组点击参数各自都不到 5 次，回合完成；身份是调用参数，不是画面。
  const header = Buffer.alloc(2048, 66).toString("base64");
  let turn = 0;
  const frames = ["A-key-4738", "B-rule", "A-key-4738", "B-rule", "A-key-4738", "B-rule", "A-key-4738", "B-rule", "A-key-4738", "B-rule"];
  const model = scriptedModel([
    { content: null, toolCalls: [call("t1", "cu.click", { x: 78, y: 48 })] },
    { content: null, toolCalls: [call("t2", "cu.click", { x: 205, y: 48 })] },
    { content: null, toolCalls: [call("t3", "cu.click", { x: 78, y: 48 })] },
    { content: null, toolCalls: [call("t4", "cu.click", { x: 205, y: 48 })] },
    { content: null, toolCalls: [call("t5", "cu.click", { x: 78, y: 48 })] },
    { content: null, toolCalls: [call("t6", "cu.click", { x: 205, y: 48 })] },
    { content: null, toolCalls: [call("t7", "cu.click", { x: 78, y: 48 })] },
    { content: null, toolCalls: [call("t8", "cu.click", { x: 205, y: 48 })] },
    { content: "Typed 14099.", toolCalls: [] },
  ]);
  const visualTool: AgentToolSpec = {
    name: "cu.click",
    description: "Click screen pixel",
    run: async () => ({ content: "Clicked.", images: [{ mimeType: "image/png", data: `${header}${frames[turn++]}!unique` }] }),
  };
  const result = await runAgentLoop({ model, tools: [visualTool], messages: [userMessage("switch views")] });
  assert.equal(result.terminalReason, "completed");
  assert.match(result.reply, /Typed 14099/);
});

test("repeating the exact same screenshot and text still triggers no-progress", async () => {
  const model = scriptedModel(Array.from({ length: 6 }, (_, index) => ({
    content: null,
    toolCalls: [call(`t${index}`, "cu.click", { x: 500, y: 500 })],
  })));
  const stuckTool: AgentToolSpec = {
    name: "cu.click",
    description: "Click screen pixel",
    run: async () => ({
      content: "Clicked.",
      images: [{ mimeType: "image/png", data: Buffer.from("identical-unchanged-screen").toString("base64") }],
    }),
  };
  const result = await runAgentLoop({ model, tools: [stuckTool], messages: [userMessage("click stuck button")] });
  assert.equal(result.terminalReason, "no_progress", "identical screenshot + text must still be caught as no progress");
});

test("default budget notice is domain-neutral and keeps the do-not-start-new-work instruction", async () => {
  const requests: AgentModelRequest[] = [];
  const model = scriptedModel([
    { content: "work", toolCalls: [call("t1", "noop")] },
    { content: "final answer", toolCalls: [] },
  ], requests);
  const result = await runAgentLoop({
    model,
    tools: [tool("noop", async () => ({ content: "ok" }))],
    messages: [userMessage("summarize the memory")],
    maxRounds: 3,
  });
  assert.equal(result.terminalReason, "completed");
  const notice = requests[1]?.messages.find((message) => message.role === "system" && String(message.content).includes("Budget notice"));
  assert.ok(notice, "budget notice is pushed on the penultimate round");
  assert.doesNotMatch(String(notice.content), /what was built/);
  assert.match(String(notice.content), /Do not start new work\./);
});

test("finalRoundNoTools withholds tools and sends a final-round instruction on the last round", async () => {
  const requests: AgentModelRequest[] = [];
  let step = 0;
  const model: AgentModel = {
    async complete(request) {
      requests.push({ ...request, tools: [...request.tools] });
      step += 1;
      if (step < 3) return { content: null, toolCalls: [call(`t${step}`, `noop_${step}`)] };
      return { content: "Final answer from gathered facts.", toolCalls: [] };
    },
  };
  const result = await runAgentLoop({
    model,
    tools: [tool("noop_1", async () => ({ content: "one" })), tool("noop_2", async () => ({ content: "two" }))],
    messages: [userMessage("look up and answer")],
    maxRounds: 3,
    finalRoundNoTools: true,
  });
  assert.equal(result.terminalReason, "completed");
  assert.equal(result.reply, "Final answer from gathered facts.");
  assert.equal(requests[0]?.tools.length, 2);
  assert.equal(requests[1]?.tools.length, 2);
  assert.equal(requests[2]?.tools.length, 0);
  const finalNotice = requests[2]?.messages.filter((message) => message.role === "system" && String(message.content).startsWith("Final round:"));
  assert.equal(finalNotice?.length, 1);
  assert.match(String(finalNotice?.[0]?.content), /tools are no longer available/);
});

test("without finalRoundNoTools the last round still receives tools (legacy default)", async () => {
  const requests: AgentModelRequest[] = [];
  let step = 0;
  const model: AgentModel = {
    async complete(request) {
      requests.push({ ...request, tools: [...request.tools] });
      step += 1;
      if (step < 3) return { content: null, toolCalls: [call(`t${step}`, "noop")] };
      return { content: "done", toolCalls: [] };
    },
  };
  const result = await runAgentLoop({
    model,
    tools: [tool("noop", async () => ({ content: "ok" }))],
    messages: [userMessage("keep tools until the end")],
    maxRounds: 3,
  });
  assert.equal(result.terminalReason, "completed");
  assert.equal(requests[2]?.tools.length, 1);
  assert.ok(!requests[2]?.messages.some((message) => message.role === "system" && String(message.content).startsWith("Final round:")));
});

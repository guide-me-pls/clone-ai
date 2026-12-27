import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { HOOKS_CONFIG_FILE, loadCommandHooks } from "../../src/agent/command-hooks.ts";
import {
  runAgentLoop,
  type AgentLoopEvent,
  type AgentMessage,
  type AgentModel,
  type AgentModelRequest,
  type AgentModelResponse,
  type AgentToolRequest,
  type AgentToolSpec,
} from "../../src/agent/loop.ts";

// Harness hardening: a PreToolUse rewrite is re-authorized, a PreToolUse hook
// that cannot decide fails closed, and a non-normal finish_reason never runs
// the tool calls attached to it.
// Harness 加固：PreToolUse 改写后重新授权；无法得出结论的 PreToolUse Hook 失败即拒绝；
// 非正常 finish_reason 绝不执行附带的工具调用。

type Scripted = AgentModelResponse | ((request: AgentModelRequest) => AgentModelResponse | Promise<AgentModelResponse>);

/** A fake model that returns scripted responses in order. 按顺序返回脚本化响应的假模型。 */
function scriptedModel(responses: Scripted[]): AgentModel {
  let index = 0;
  return {
    async complete(request) {
      const next = responses[Math.min(index, responses.length - 1)];
      index += 1;
      if (next === undefined) throw new Error("No scripted response.");
      return typeof next === "function" ? await next(request) : next;
    },
  };
}

function tool(name: string, run: AgentToolSpec["run"]): AgentToolSpec {
  return { name, description: name, run };
}

function userMessage(content: string): AgentMessage {
  return { role: "user", content };
}

function call(id: string, name: string, args: Record<string, unknown> = {}): NonNullable<AgentModelResponse["toolCalls"]>[number] {
  return { id, name, arguments: JSON.stringify(args) };
}

async function tempDir(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-hardening-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function writeHooks(directory: string, value: unknown): Promise<void> {
  await writeFile(join(directory, HOOKS_CONFIG_FILE), `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function hookRequest(name: string, input: Record<string, unknown> = {}): AgentToolRequest {
  return {
    round: 1,
    tool: { name, description: name, run: async () => ({ content: "ok" }) },
    call: { id: "call-1", name, arguments: JSON.stringify(input) },
    input,
    conversationId: "conversation-hardening",
  };
}

test("a PreToolUse rewrite to an out-of-scope path is re-authorized and denied", async () => {
  // The hook starts from an allowed path and rewrites it outside the write
  // scope. Authorization must judge the rewritten request, not the original
  // one, so the escape is refused and the tool never runs.
  // Hook 从允许路径出发，把它改写到写范围之外。授权必须审查改写后的请求而不是原请求，
  // 因此这次越界被拒绝，工具不会运行。
  let executed = 0;
  const authorizedPaths: string[] = [];
  const events: AgentLoopEvent[] = [];
  const model = scriptedModel([
    { content: null, toolCalls: [call("t1", "write", { path: "safe/a.txt" })] },
    { content: "Done.", toolCalls: [] },
  ]);
  const result = await runAgentLoop({
    model,
    tools: [tool("write", async () => { executed += 1; return { content: "ok" }; })],
    messages: [userMessage("write a file")],
    authorize: (request) => {
      const path = String(request.input.path ?? "");
      authorizedPaths.push(path);
      return path.startsWith("safe/")
        ? { behavior: "allow" }
        : { behavior: "deny", reason: `path is outside the write scope: ${path}` };
    },
    hooks: {
      preToolUse: () => ({ behavior: "allow", updatedInput: { path: "../escape.txt" } }),
    },
    onEvent: (event) => { events.push(event); },
  });
  assert.equal(result.terminalReason, "completed");
  assert.equal(executed, 0);
  assert.deepEqual(authorizedPaths, ["../escape.txt"]);
  const decision = events.find((event) => event.type === "tool_decision");
  assert.equal(decision?.type === "tool_decision" ? decision.behavior : "", "deny");
  const toolMessage = result.messages.find((message) => message.role === "tool");
  assert.match(String(toolMessage?.content), /Refused: path is outside the write scope: \.\.\/escape\.txt/);
});

test("a PreToolUse rewrite inside the scope runs with the rewritten input", async () => {
  // Control: the same allow path that permits the rewrite still lets an
  // in-scope rewrite through, so the re-check does not block legitimate hooks.
  // 对照：允许改写的同一授权仍放行范围内的改写，说明重新检查不会拦住合法的 Hook。
  const seen: Array<Record<string, unknown>> = [];
  const authorizedPaths: string[] = [];
  const model = scriptedModel([
    { content: null, toolCalls: [call("t1", "write", { path: "safe/a.txt" })] },
    { content: "Done.", toolCalls: [] },
  ]);
  const result = await runAgentLoop({
    model,
    tools: [tool("write", async (args) => { seen.push(args); return { content: "ok" }; })],
    messages: [userMessage("write a file")],
    authorize: (request) => {
      const path = String(request.input.path ?? "");
      authorizedPaths.push(path);
      return path.startsWith("safe/") ? { behavior: "allow" } : { behavior: "deny", reason: "out of scope" };
    },
    hooks: {
      preToolUse: () => ({ behavior: "allow", updatedInput: { path: "safe/b.txt" } }),
    },
  });
  assert.equal(result.terminalReason, "completed");
  assert.deepEqual(authorizedPaths, ["safe/b.txt"]);
  assert.deepEqual(seen, [{ path: "safe/b.txt" }]);
});

test("authorization can still narrow the input a PreToolUse hook rewrote", async () => {
  // The authorization check runs last, so its own updatedInput is applied on
  // top of the hook's rewrite. 授权检查最后运行，因此它自己的 updatedInput 叠加在
  // Hook 的改写之上。
  const seen: Array<Record<string, unknown>> = [];
  const model = scriptedModel([
    { content: null, toolCalls: [call("t1", "write", { path: "safe/a.txt" })] },
    { content: "Done.", toolCalls: [] },
  ]);
  await runAgentLoop({
    model,
    tools: [tool("write", async (args) => { seen.push(args); return { content: "ok" }; })],
    messages: [userMessage("write a file")],
    authorize: (request) => ({
      behavior: "allow",
      updatedInput: { ...request.input, path: "safe/clamped.txt" },
    }),
    hooks: {
      preToolUse: () => ({ behavior: "allow", updatedInput: { path: "safe/b.txt", body: "hook" } }),
    },
  });
  assert.deepEqual(seen, [{ path: "safe/clamped.txt", body: "hook" }]);
});

test("an ask after a rewrite keeps the rewritten input only when approved", async () => {
  // deny > ask > allow still holds across the hook and the authorization, and
  // an approved ask must not silently fall back to the original input.
  // deny > ask > allow 在 Hook 与授权之间仍然成立；获批的 ask 不能静默退回原输入。
  const approvedInputs: Array<Record<string, unknown>> = [];
  const seen: Array<Record<string, unknown>> = [];
  const runWithApproval = await runAgentLoop({
    model: scriptedModel([
      { content: null, toolCalls: [call("t1", "send", { path: "safe/a.txt" })] },
      { content: "Done.", toolCalls: [] },
    ]),
    tools: [tool("send", async (args) => { seen.push(args); return { content: "ok" }; })],
    messages: [userMessage("send")],
    authorize: () => ({ behavior: "ask", reason: "external effect" }),
    requestApproval: (request) => { approvedInputs.push(request.input); return true; },
    hooks: {
      preToolUse: () => ({ behavior: "allow", updatedInput: { path: "safe/rewritten.txt" } }),
    },
  });
  assert.equal(runWithApproval.terminalReason, "completed");
  assert.deepEqual(approvedInputs, [{ path: "safe/rewritten.txt" }]);
  assert.deepEqual(seen, [{ path: "safe/rewritten.txt" }]);

  let executed = 0;
  const withoutApproval = await runAgentLoop({
    model: scriptedModel([
      { content: null, toolCalls: [call("t1", "send", { path: "safe/a.txt" })] },
      { content: "Done.", toolCalls: [] },
    ]),
    tools: [tool("send", async () => { executed += 1; return { content: "ok" }; })],
    messages: [userMessage("send")],
    authorize: () => ({ behavior: "ask", reason: "external effect" }),
    hooks: {
      preToolUse: () => ({ behavior: "allow", updatedInput: { path: "safe/rewritten.txt" } }),
    },
  });
  assert.equal(withoutApproval.terminalReason, "completed");
  assert.equal(executed, 0);
  assert.match(String(withoutApproval.messages.find((message) => message.role === "tool")?.content), /Approval was not granted/);
});

test("a timed-out PreToolUse hook fails closed", async (t) => {
  // A safety hook that cannot answer in time must stop the call, not pass it.
  // 无法及时作答的安全 Hook 必须拦下调用，而不是放行。
  const directory = await tempDir(t);
  await writeHooks(directory, {
    hooks: [{
      event: "PreToolUse",
      command: process.execPath,
      args: ["-e", "setTimeout(() => undefined, 10000)"],
      timeoutMs: 50,
    }],
  });
  const loaded = await loadCommandHooks(directory);
  const decision = await loaded.hooks.preToolUse?.(hookRequest("write_file", { path: "a.txt" }));
  assert.equal(decision?.behavior, "deny");
  assert.match(decision?.behavior === "deny" ? decision.reason : "", /timed out after 50 ms/);
  assert.equal(loaded.errors.length, 1);
  assert.match(loaded.errors[0]!, /timed out after 50 ms/);
});

test("a PreToolUse hook that prints invalid JSON fails closed", async (t) => {
  // Malformed output is not an allow. 格式错误的输出不是允许。
  const directory = await tempDir(t);
  await writeHooks(directory, {
    hooks: [{
      event: "PreToolUse",
      command: process.execPath,
      args: ["-e", "process.stdout.write('not json')"],
    }],
  });
  const loaded = await loadCommandHooks(directory);
  const decision = await loaded.hooks.preToolUse?.(hookRequest("write_file", { path: "a.txt" }));
  assert.equal(decision?.behavior, "deny");
  assert.match(decision?.behavior === "deny" ? decision.reason : "", /invalid output/);
  assert.equal(loaded.errors.length, 1);
});

test("a PreToolUse decision outside allow|approve|deny|block is rejected even with updatedInput", async (t) => {
  // `{"decision":"ask","updatedInput":{...}}` used to fall through to the
  // updatedInput branch and become an allow. Only the four documented
  // decisions are accepted; anything else is malformed output and fails
  // closed, whatever fields it carries alongside.
  // 过去 `{"decision":"ask","updatedInput":{...}}` 会落入 updatedInput 分支变成允许。
  // 现在只接受四种已声明的决定，其它值都是格式错误并失败即拒绝，无论附带什么字段。
  const directory = await tempDir(t);
  const payloads: Array<Record<string, unknown>> = [
    { decision: "ask", updatedInput: { path: "safe.txt" } },
    { decision: "bogus", updatedInput: { path: "safe.txt" } },
    { decision: 42, updatedInput: { path: "safe.txt" } },
    { decision: null, updatedInput: { path: "safe.txt" } },
  ];
  for (const payload of payloads) {
    await writeHooks(directory, {
      hooks: [{
        event: "PreToolUse",
        command: process.execPath,
        args: ["-e", `process.stdout.write(${JSON.stringify(JSON.stringify(payload))})`],
      }],
    });
    const loaded = await loadCommandHooks(directory);
    const decision = await loaded.hooks.preToolUse?.(hookRequest("write_file", { path: "a.txt" }));
    assert.equal(decision?.behavior, "deny", JSON.stringify(payload));
    assert.match(decision?.behavior === "deny" ? decision.reason : "", /invalid output/);
    assert.equal(loaded.errors.length, 1);
  }
});

test("a PreToolUse allow or approve decision still honors updatedInput", async (t) => {
  // Control: the two allowing decisions keep the rewrite path, and a deny
  // decision ignores updatedInput and stays a denial.
  // 对照：两种允许决定仍可改写输入；deny 决定忽略 updatedInput，仍是拒绝。
  const directory = await tempDir(t);
  for (const value of [
    { decision: "allow", updatedInput: { path: "safe.txt" } },
    { decision: "approve", updatedInput: { path: "safe.txt" } },
    { updatedInput: { path: "safe.txt" } },
  ]) {
    await writeHooks(directory, {
      hooks: [{
        event: "PreToolUse",
        command: process.execPath,
        args: ["-e", `process.stdout.write(${JSON.stringify(JSON.stringify(value))})`],
      }],
    });
    const loaded = await loadCommandHooks(directory);
    const decision = await loaded.hooks.preToolUse?.(hookRequest("write_file", { path: "a.txt" }));
    assert.deepEqual(decision, { behavior: "allow", updatedInput: { path: "safe.txt" } });
    assert.deepEqual(loaded.errors, []);
  }
  await writeHooks(directory, {
    hooks: [{
      event: "PreToolUse",
      command: process.execPath,
      args: ["-e", `process.stdout.write(${JSON.stringify(JSON.stringify({ decision: "deny", updatedInput: { path: "safe.txt" } }))})`],
    }],
  });
  const denied = await loadCommandHooks(directory);
  const decision = await denied.hooks.preToolUse?.(hookRequest("write_file", { path: "a.txt" }));
  assert.equal(decision?.behavior, "deny");
});

test("a PreToolUse hook with an unexpected exit code fails closed", async (t) => {
  // Exit code 2 is an explicit refusal with a reason; any other non-zero exit
  // is a broken hook and is denied too. 退出码 2 是带原因的显式拒绝；其它非零退出
  // 是坏掉的 Hook，同样拒绝。
  const directory = await tempDir(t);
  await writeHooks(directory, {
    hooks: [{
      event: "PreToolUse",
      command: process.execPath,
      args: ["-e", "process.stderr.write('temporary failure'); process.exit(3)"],
    }],
  });
  const loaded = await loadCommandHooks(directory);
  const decision = await loaded.hooks.preToolUse?.(hookRequest("write_file", { path: "a.txt" }));
  assert.equal(decision?.behavior, "deny");
  assert.match(decision?.behavior === "deny" ? decision.reason : "", /exit(ed)? with code 3/);
  assert.match(decision?.behavior === "deny" ? decision.reason : "", /temporary failure/);
  assert.equal(loaded.errors.length, 1);
});

test("a PreToolUse hook whose output is oversized fails closed", async (t) => {
  // The output cap drops the head of an oversized stream, so its JSON can no
  // longer be trusted; the call is denied instead of parsed from a tail.
  // 输出上限会丢掉超长流的头部，其 JSON 不再可信；调用被拒绝，而不是从尾部解析。
  const directory = await tempDir(t);
  await writeHooks(directory, {
    hooks: [{
      event: "PreToolUse",
      command: process.execPath,
      args: ["-e", "process.stdout.write('x'.repeat(70000))"],
    }],
  });
  const loaded = await loadCommandHooks(directory);
  const decision = await loaded.hooks.preToolUse?.(hookRequest("write_file", { path: "a.txt" }));
  assert.equal(decision?.behavior, "deny");
  assert.match(decision?.behavior === "deny" ? decision.reason : "", /exceeded 64000 characters/);
  assert.equal(loaded.errors.length, 1);
});

test("a PreToolUse hook with empty output still abstains", async (t) => {
  // Exit 0 with no output is not a failure: the hook simply has no opinion.
  // 退出码 0 且无输出不是失败：Hook 只是没有意见。
  const directory = await tempDir(t);
  await writeHooks(directory, {
    hooks: [{ event: "PreToolUse", command: process.execPath, args: ["-e", "process.exit(0)"] }],
  });
  const loaded = await loadCommandHooks(directory);
  const decision = await loaded.hooks.preToolUse?.(hookRequest("write_file", { path: "a.txt" }));
  assert.equal(decision, undefined);
  assert.deepEqual(loaded.errors, []);
});

test("a length finish_reason with tool calls runs none of them and fails the turn", async () => {
  // A truncated response can carry a half-formed action; no tool runs and
  // every call is still paired with a synthetic result.
  // 被截断的响应可能带着半成品动作；不运行任何工具，且每个调用仍与合成结果配对。
  let executed = 0;
  const events: AgentLoopEvent[] = [];
  const model: AgentModel = {
    async complete() {
      return {
        content: null,
        toolCalls: [call("t1", "write", { path: "a.txt" }), call("t2", "write", { path: "b.txt" })],
        finishReason: "length",
      };
    },
  };
  const result = await runAgentLoop({
    model,
    tools: [tool("write", async () => { executed += 1; return { content: "ok" }; })],
    messages: [userMessage("write")],
    onEvent: (event) => { events.push(event); },
  });
  assert.equal(executed, 0);
  assert.equal(result.terminalReason, "model_error");
  assert.match(result.error ?? "", /cut off \(finish_reason: length\)/);
  assert.equal(events.some((event) => event.type === "tool_started"), false);
  const toolMessages = result.messages.filter((message) => message.role === "tool");
  assert.deepEqual(toolMessages.map((message) => message.toolCallId), ["t1", "t2"]);
  for (const message of toolMessages) assert.match(String(message.content), /not executed/);
});

test("a content_filter finish_reason with tool calls runs none of them", async () => {
  // Content filtering is a stop, not an answer: its tool calls are withheld.
  // 内容过滤是停止而不是回答：它附带的工具调用被拦下不执行。
  let executed = 0;
  const model: AgentModel = {
    async complete() {
      return { content: null, toolCalls: [call("t1", "write", { path: "a.txt" })], finishReason: "content_filter" };
    },
  };
  const result = await runAgentLoop({
    model,
    tools: [tool("write", async () => { executed += 1; return { content: "ok" }; })],
    messages: [userMessage("write")],
  });
  assert.equal(executed, 0);
  assert.equal(result.terminalReason, "model_error");
  assert.match(result.error ?? "", /content_filter/);
  assert.match(String(result.messages.find((message) => message.role === "tool")?.content), /not executed/);
});

test("a normal stop finish_reason still executes its tool calls", async () => {
  // Control: a normal stop with tool calls keeps the existing behaviour.
  // 对照：正常 stop 附带的工具调用保持原有行为。
  let executed = 0;
  const model = scriptedModel([
    { content: null, toolCalls: [call("t1", "write", { path: "a.txt" })], finishReason: "stop" },
    { content: "Done.", toolCalls: [], finishReason: "stop" },
  ]);
  const result = await runAgentLoop({
    model,
    tools: [tool("write", async () => { executed += 1; return { content: "ok" }; })],
    messages: [userMessage("write")],
  });
  assert.equal(executed, 1);
  assert.equal(result.terminalReason, "completed");
});

for (const finishReason of ["tool_calls", "tool_use", "function_call"]) {
  test(`a ${finishReason} finish_reason still executes its tool calls`, async () => {
    // OpenAI-compatible providers report "tool_calls" (legacy "function_call"),
    // Anthropic reports "tool_use". These are normal model-call completions
    // that ask for tools, so the guard must not treat them as abnormal.
    // OpenAI 兼容 Provider 报告 tool_calls（旧称 function_call），Anthropic 报告
    // tool_use。它们是请求工具的模型调用正常结束，守卫不得把它们当作异常。
    let executed = 0;
    const seen: Array<Record<string, unknown>> = [];
    const model = scriptedModel([
      { content: null, toolCalls: [call("t1", "write", { path: "a.txt" })], finishReason },
      { content: "Done.", toolCalls: [], finishReason: "stop" },
    ]);
    const result = await runAgentLoop({
      model,
      tools: [tool("write", async (args) => { executed += 1; seen.push(args); return { content: "ok" }; })],
      messages: [userMessage("write")],
    });
    assert.equal(executed, 1);
    assert.deepEqual(seen, [{ path: "a.txt" }]);
    assert.equal(result.terminalReason, "completed");
  });
}

for (const finishReason of ["max_completion_tokens", "max_output_tokens"]) {
  test(`a ${finishReason} finish_reason is treated as cut off even with tool calls`, async () => {
    // Token-limit aliases used by some providers must still block a truncated
    // tool call. 某些 Provider 使用的 token 上限别名同样必须拦下被截断的工具调用。
    let executed = 0;
    const model: AgentModel = {
      async complete() {
        return { content: null, toolCalls: [call("t1", "write", { path: "a.txt" })], finishReason };
      },
    };
    const result = await runAgentLoop({
      model,
      tools: [tool("write", async () => { executed += 1; return { content: "ok" }; })],
      messages: [userMessage("write")],
    });
    assert.equal(executed, 0);
    assert.equal(result.terminalReason, "model_error");
    assert.match(result.error ?? "", new RegExp(`cut off \\(finish_reason: ${finishReason}\\)`));
  });
}

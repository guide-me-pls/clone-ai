import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  MAIN_AGENT_COMPLETION_GATE_MAX_NUDGES,
  createMainAgentCompletionGate,
  isDeliverableEffect,
  isDeliverableRequest,
} from "../src/main-agent/completion-gate.ts";
import { runNativeMainAgentTurn } from "../src/main-agent/native-runtime.ts";

function sseResponse(chunks: unknown[]): Response {
  const body = `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function textResponse(text: string): Response {
  return sseResponse([
    { choices: [{ delta: { content: text } }] },
    { choices: [{ delta: {}, finish_reason: "stop" }] },
  ]);
}

function toolCallResponse(id: string, name: string, args: Record<string, unknown>): Response {
  return sseResponse([
    { choices: [{ delta: { tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] } }] },
    { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
  ]);
}

test("a real action request is deliverable while a question about it is not", () => {
  const aipcRequest = "http://10.13.111.40:1800/aircraft-mend-ai/console/manual-management/toolbox/amm/737ng 看一下焦祥雨新建，重新打开，修复中的 bug，修复这些bug，用clone-ai";
  const continueRequest = "继续做，别停在分析。把 737NG/ToolBox 这 11 条里能改代码修的缺陷按优先级修掉";
  const explicitFix = "现在立即开始修，不要再读文件或搜索了。立刻调用 create_workspace + dispatch_task 派 Worker 改代码";
  assert.equal(isDeliverableRequest(aipcRequest), true);
  assert.equal(isDeliverableRequest(continueRequest), true);
  assert.equal(isDeliverableRequest(explicitFix), true);
  assert.equal(isDeliverableRequest("帮我修复 render.py 里的缩进问题"), true);
  assert.equal(isDeliverableRequest("部署到预上线环境"), true);
  assert.equal(isDeliverableRequest("把这份报告整理成 PPT"), true);
  assert.equal(isDeliverableRequest("能不能帮我修复这个 bug？"), true);
  assert.equal(isDeliverableRequest("这个 bug 怎么修复？"), false);
  assert.equal(isDeliverableRequest("为什么修复失败了？"), false);
  assert.equal(isDeliverableRequest("帮我看看这个页面有什么 bug"), false);
  assert.equal(isDeliverableRequest("帮我看看为什么按钮不更新"), false);
  assert.equal(isDeliverableRequest("审查一下这个 PR"), false);
  assert.equal(isDeliverableRequest("解释一下这段代码"), false);
  assert.equal(isDeliverableRequest("只读审查这个 PR，不要修改"), false);
  assert.equal(isDeliverableRequest("继续"), false);
});

test("delivery effects are observed only from write work, not from reads or information-only plans", () => {
  assert.equal(isDeliverableEffect("dispatch_task", JSON.stringify({ objective: "fix", acceptanceCriteria: ["ok"], responsibility: "write" })), true);
  assert.equal(isDeliverableEffect("dispatch_task", JSON.stringify({ objective: "look", acceptanceCriteria: ["ok"], responsibility: "read" })), false);
  assert.equal(isDeliverableEffect("propose_work_plan", JSON.stringify({ summary: "fix it", steps: [{ id: "s1" }], deliverableStepId: "s1" })), true);
  assert.equal(isDeliverableEffect("propose_work_plan", JSON.stringify({ summary: "answer", steps: [{ id: "s1" }], informationOnly: true })), false);
  assert.equal(isDeliverableEffect("propose_work_plan", JSON.stringify({ summary: "fix it", steps: [] })), false);
  assert.equal(isDeliverableEffect("verify_parallel", JSON.stringify({ objective: "check", repairs: [{ id: "r1" }] })), true);
  assert.equal(isDeliverableEffect("verify_parallel", JSON.stringify({ objective: "check", checks: [{ id: "c1" }] })), false);
  assert.equal(isDeliverableEffect("create_workspace", JSON.stringify({ projectRoot: "/tmp/project" })), false);
  assert.equal(isDeliverableEffect("read_file", JSON.stringify({ path: "/tmp/project/render.py" })), false);
});

test("the gate pushes an action turn at most the configured times when no delivery was observed", () => {
  const gate = createMainAgentCompletionGate({ text: "帮我修复 render.py 里的缩进问题" });
  assert.equal(gate.enabled, true);
  assert.equal(gate.beforeFinish(), undefined);
  gate.observeToolCompleted("read_file", JSON.stringify({ path: "render.py" }), false);
  const first = gate.beforeFinish();
  assert.match(first ?? "", /Completion check \(1\/2\)/);
  assert.match(first ?? "", /not by itself the requested outcome/);
  const second = gate.beforeFinish();
  assert.match(second ?? "", /Completion check \(2\/2\)/);
  assert.equal(gate.beforeFinish(), undefined);
  assert.equal(gate.state().nudges, MAIN_AGENT_COMPLETION_GATE_MAX_NUDGES);
});

test("the gate stays silent after a write dispatch, on questions, and in computer-use-only modes", () => {
  const delivered = createMainAgentCompletionGate({ text: "帮我修复 render.py 里的缩进问题" });
  delivered.observeToolCompleted("dispatch_task", JSON.stringify({ objective: "fix", acceptanceCriteria: ["ok"], responsibility: "write" }), false);
  assert.equal(delivered.beforeFinish(), undefined);

  const failedDispatch = createMainAgentCompletionGate({ text: "帮我修复 render.py 里的缩进问题" });
  failedDispatch.observeToolCompleted("dispatch_task", JSON.stringify({ objective: "fix", acceptanceCriteria: ["ok"], responsibility: "write" }), true);
  assert.equal(failedDispatch.state().deliverableEffect, false);
  assert.match(failedDispatch.beforeFinish() ?? "", /Completion check/);

  assert.equal(createMainAgentCompletionGate({ text: "解释一下这段代码" }).enabled, false);
  assert.equal(createMainAgentCompletionGate({ text: "帮我修复 render.py 里的缩进问题", enabled: false }).enabled, false);
});

test("the native Main Agent keeps working after a findings-only reply to an action request", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-completion-gate-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const chatBodies: Array<{ messages: Array<{ role: string; content?: string }> }> = [];
  let chatCalls = 0;
  const fetchImpl = (async (url: string, init: RequestInit) => {
    if (!String(url).endsWith("/chat/completions")) {
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }
    chatBodies.push(JSON.parse(String(init.body)) as { messages: Array<{ role: string; content?: string }> });
    chatCalls += 1;
    if (chatCalls === 1) return toolCallResponse("c1", "get_authority", {});
    if (chatCalls === 2) return textResponse("已定位根因并列出修复点，下一步可以修改 render.py。");
    if (chatCalls === 3) return textResponse("分析到此结束，建议后续再处理。");
    return textResponse("确认阻塞：当前会话没有目标仓库的访问权限，无法提交修改。");
  }) as unknown as typeof fetch;

  const result = await runNativeMainAgentTurn({
    dataDirectory: directory,
    text: "帮我修复 render.py 里的缩进问题",
    source: "cli",
    endpoint: { baseUrl: "http://gateway", model: "test-model" },
    fetchImpl,
  });

  assert.equal(result.error, undefined);
  assert.equal(chatCalls, 4);
  assert.equal(result.reply, "确认阻塞：当前会话没有目标仓库的访问权限，无法提交修改。");
  const afterFirstCheck = JSON.stringify(chatBodies[2]?.messages ?? []);
  assert.match(afterFirstCheck, /Completion check \(1\/2\)/);
  const afterSecondCheck = JSON.stringify(chatBodies[3]?.messages ?? []);
  assert.match(afterSecondCheck, /Completion check \(2\/2\)/);
});

test("a plain question ends on the first reply without a completion check", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-completion-gate-question-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  let chatCalls = 0;
  const fetchImpl = (async (url: string) => {
    if (!String(url).endsWith("/chat/completions")) {
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }
    chatCalls += 1;
    return textResponse("依赖注入是一种把依赖从外部传入的设计方式。");
  }) as unknown as typeof fetch;

  const result = await runNativeMainAgentTurn({
    dataDirectory: directory,
    text: "什么是依赖注入？",
    source: "cli",
    endpoint: { baseUrl: "http://gateway", model: "test-model" },
    fetchImpl,
  });

  assert.equal(result.error, undefined);
  assert.equal(chatCalls, 1);
  assert.equal(result.reply, "依赖注入是一种把依赖从外部传入的设计方式。");
});

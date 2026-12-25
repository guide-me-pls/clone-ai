/**
 * Tests for zero-model-overhead harness upgrades: post-inference steering barrier and monotonic stale tool-result pruning.
 * 针对零模型开销 Harness 升级的测试：推理后工具前用户转向闸与单调可恢复的旧工具结果清理。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { runAgentLoop, type AgentMessage, type AgentToolSpec } from "../src/agent/loop.ts";

test("steering arriving during model inference withholds pending tool calls and pairs them before the owner message", async () => {
  const pending: string[] = [];
  let releaseFirstModel!: () => void;
  const firstModelGate = new Promise<void>((resolve) => { releaseFirstModel = resolve; });
  let markModelBlocked!: () => void;
  const modelBlockedSignal = new Promise<void>((resolve) => { markModelBlocked = resolve; });
  const seenRequests: AgentMessage[][] = [];
  let modelCalls = 0;

  let writeExecuted = 0;
  const writeTool: AgentToolSpec = {
    name: "submit_order",
    description: "Submit an order (write)",
    run: async () => {
      writeExecuted += 1;
      return { content: "ORDER_SUBMITTED" };
    },
  };

  const loopPromise = runAgentLoop({
    model: {
      async complete(request) {
        modelCalls += 1;
        seenRequests.push(request.messages.map((m) => ({ ...m })));
        if (modelCalls === 1) {
          markModelBlocked();
          await firstModelGate;
          return {
            content: "Submitting now.",
            toolCalls: [{ id: "call-1", name: "submit_order", arguments: '{"item":"laptop"}' }],
          };
        }
        return { content: "Stopped — I did not submit anything.", toolCalls: [] };
      },
    },
    tools: [writeTool],
    messages: [{ role: "user", content: "Buy a laptop" }],
    drainQueuedInput: () => pending.splice(0, pending.length),
  });

  // While model 1 is thinking, owner changes their mind.
  // 模型 1 思考期间，所有者改变主意发来新指令。
  await modelBlockedSignal;
  pending.push("[Owner follow-up]: Stop! Do not submit the laptop order, cancel it instead.");
  releaseFirstModel();
  const result = await loopPromise;

  assert.equal(writeExecuted, 0, "dangerous write tool must NOT run when owner steered during model inference");
  assert.equal(modelCalls, 2, "loop must call model once more so it sees the new instruction");
  const secondReq = seenRequests[1]!;
  const lastTwo = secondReq.slice(-2);
  assert.equal(lastTwo[0]!.role, "tool");
  assert.equal((lastTwo[0] as { toolCallId?: string }).toolCallId, "call-1");
  assert.match(String(lastTwo[0]!.content), /withheld|not executed|superseded/i);
  assert.equal(lastTwo[1]!.role, "user");
  assert.match(String(lastTwo[1]!.content), /Do not submit the laptop order/);

  // Every assistant tool_call in final messages has exactly one matching tool result.
  // 最终消息里每个 assistant 工具调用都恰好对应一个 tool 结果。
  const toolCallIds = result.messages.flatMap((m) => (m.role === "assistant" ? (m.toolCalls ?? []).map((t) => t.id) : []));
  const toolResultIds = result.messages.filter((m) => m.role === "tool").map((m) => (m as { toolCallId: string }).toolCallId);
  assert.deepEqual(toolCallIds.sort(), toolResultIds.sort());
});

test("queued input arriving during inference does not block a new turn when queue is empty", async () => {
  let executed = 0;
  const result = await runAgentLoop({
    model: {
      async complete() {
        if (executed === 0) return { content: "", toolCalls: [{ id: "a", name: "ping", arguments: "{}" }] };
        return { content: "Done", toolCalls: [] };
      },
    },
    tools: [{ name: "ping", description: "ping", run: async () => { executed += 1; return { content: "pong" }; } }],
    messages: [{ role: "user", content: "ping please" }],
    drainQueuedInput: () => [],
  });
  assert.equal(executed, 1);
  assert.equal(result.reply, "Done");
});

test("monotonic stale tool-result and screenshot pruning saves tokens and never mutates stubs once written", async () => {
  const sentTexts: string[][] = [];
  let modelCalls = 0;
  const fakePng = (i: number) => ({ type: "image_url" as const, image_url: { url: `data:image/png;base64,${"A".repeat(50_000)}-${i}` } });

  await runAgentLoop({
    model: {
      async complete(request) {
        modelCalls += 1;
        sentTexts.push(request.messages.map((m) => JSON.stringify(m)));
        if (modelCalls <= 8) {
          return { content: "", toolCalls: [{ id: `tc-${modelCalls}`, name: "read_file", arguments: JSON.stringify({ path: `src/file-${modelCalls}.ts` }) }] };
        }
        return { content: "Done", toolCalls: [] };
      },
    },
    tools: [{
      name: "read_file",
      description: "read a file",
      run: async (args) => ({
        content: `FILE_CONTENT_${String(args.path)}_${"x".repeat(6_000)}`,
        images: [{ mimeType: "image/png", data: "A".repeat(50_000) }],
      }),
    }],
    messages: [{ role: "user", content: "inspect files" }],
    toolResultBudget: {
      perResultChars: 8_000,
      staleToolPrune: { keepRecent: 3, keepImages: 2, minChars: 500 },
    },
  });

  // Last model request: 8 tool results total; 3 newest whole, 5 oldest replaced by stable compact stubs.
  // 最后一次模型请求：共 8 个工具结果，最新 3 个完整，最早 5 个被换成紧凑占位说明。
  const lastMsgs = sentTexts.at(-1)!;
  const toolMsgs = lastMsgs.filter((s) => s.includes('"role":"tool"')).map((s) => JSON.parse(s) as { content: unknown });
  assert.equal(toolMsgs.length, 8);
  const oldStubs = toolMsgs.slice(0, 5);
  const fresh = toolMsgs.slice(5);
  for (const stub of oldStubs) {
    const textPart = typeof stub.content === "string"
      ? stub.content
      : (stub.content as Array<{ type: string; text?: string }>).filter((x) => x.type === "text").map((x) => x.text ?? "").join("\n");
    assert.ok(textPart.startsWith("[Cleared older tool result") && textPart.length < 350, `old stub must be compact, got ${textPart.slice(0, 200)}`);
    assert.ok(textPart.includes("read_file") && textPart.includes("src/file-"), "stub names tool and args path for re-read");
    assert.ok(!textPart.includes("xxx"), "stub does not carry bulk content");
  }
  for (const item of fresh) {
    assert.ok(JSON.stringify(item.content).includes("FILE_CONTENT_"), "recent 3 results stay verbatim");
  }

  // Count how many image_url parts survive in the final request (must be <= keepImages = 2).
  // 最后一次请求中保留的图片片段数量不得超过 keepImages=2。
  const imageParts = sentTexts.at(-1)!.reduce((acc, raw) => {
    const parsed = JSON.parse(raw) as { content?: unknown };
    return acc + (Array.isArray(parsed.content) ? parsed.content.filter((p) => (p as { type?: string }).type === "image_url").length : 0);
  }, 0);
  assert.ok(imageParts <= 2, `expected <= 2 images in final request, got ${imageParts}`);

  // Monotonic stability: once a stub appears for toolCallId tc-1, its exact string in subsequent requests never changes (KV-cache friendly).
  // 单调稳定性：某条占位符一旦生成，后续每一轮该字符串逐字不变（保护 KV Cache 前缀命中）。
  let firstSeenStub: string | undefined;
  for (const req of sentTexts) {
    const parsedList = req.map((r) => JSON.parse(r) as { role?: string; toolCallId?: string; content: unknown });
    const found = parsedList.find((m) => m.role === "tool" && m.toolCallId === "tc-1");
    if (found === undefined) continue; // Before round 1 finishes, tc-1 has not been emitted yet. 第 1 轮工具结果产生前还没有 tc-1。
    const contentStr = typeof found.content === "string" ? found.content : JSON.stringify(found.content);
    if (contentStr.includes("[Cleared older tool result")) {
      if (firstSeenStub === undefined) firstSeenStub = contentStr;
      else assert.equal(contentStr, firstSeenStub, "stub text must remain byte-identical once created (prefix cache stable)");
    }
  }
  assert.ok(firstSeenStub !== undefined, "tc-1 was eventually replaced by a stable stub");
});

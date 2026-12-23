/**
 * Adversarial review tests for orchestrator dispatch and tool-call batching.
 * 编排派发与工具调用批处理的对抗性评审测试。
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { runAgentLoop, type AgentModelResponse, type AgentToolSpec } from "../src/agent/loop.ts";
import { buildResponsibilityPlan } from "../src/planning/fallback-planner.ts";
import { dispatchTaskTool, isDispatchParallelSafe } from "../src/main-agent/tools/dispatch-task.ts";
import { pinEnv } from "./helpers/pinned-env.ts";

async function tempDir(t: TestContext, prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return directory;
}

/**
 * Build a loop tool around an async handler with optional per-call safety.
 * 把异步处理函数包装成带可选按调用并行判定的 Loop 工具。
 */
function loopTool(
  name: string,
  handler: (args: Record<string, unknown>) => Promise<string>,
  isParallelSafe?: (args: Record<string, unknown>) => boolean,
): AgentToolSpec {
  return {
    name,
    description: name,
    ...(isParallelSafe === undefined ? {} : { isParallelSafe }),
    run: async (args) => ({ content: await handler(args) }),
  };
}

test("isParallelSafe throwing or malformed JSON degrades to serial execution without breaking the turn", async () => {
  let throwingCallsExecuted = 0;
  const readTool = loopTool("read", async (args) => {
    if (args.id === 2) throwingCallsExecuted += 1;
    await new Promise((resolveWait) => setTimeout(resolveWait, 10));
    return "read ok";
  }, (args) => {
    if (args.throwCheck === true) throw new Error("predicate exploded");
    return args.safe === true;
  });

  let round = 0;
  const result = await runAgentLoop({
    model: {
      async complete(): Promise<AgentModelResponse> {
        round += 1;
        if (round === 1) {
          return {
            content: null,
            toolCalls: [
              { id: "c1", name: "read", arguments: JSON.stringify({ id: 1, safe: true }) },
              { id: "c2", name: "read", arguments: JSON.stringify({ id: 2, safe: true, throwCheck: true }) },
              { id: "c3", name: "read", arguments: '{"id":3,"safe":' },
              { id: "c4", name: "read", arguments: JSON.stringify({ id: 4, safe: true }) },
            ],
          };
        }
        return { content: "done", toolCalls: [] };
      },
    },
    tools: [readTool],
    messages: [{ role: "user", content: "batch" }],
    maxRounds: 2,
  });

  assert.equal(result.terminalReason, "completed");
  assert.equal(result.toolCalls, 4);
  const toolMessages = result.messages.filter((message) => message.role === "tool");
  assert.equal(toolMessages.length, 4);
  const pairedIds = toolMessages.map((message) => (message.role === "tool" ? message.toolCallId : ""));
  assert.deepEqual(pairedIds, ["c1", "c2", "c3", "c4"]);
  const failedIds = toolMessages
    .filter((message) => String(message.content).startsWith("Tool read failed:"))
    .map((message) => message.toolCallId ?? "");
  assert.deepEqual(failedIds, ["c3"], "only malformed JSON fails; a throwing isParallelSafe predicate falls back to serial run");
  assert.equal(throwingCallsExecuted, 1, "tool with a throwing isParallelSafe predicate still runs normally");
});

test("non-safe tool forms a barrier: [read, write-unsafe, read] never overlaps later safe calls", async () => {
  const intervals: Array<{ name: string; start: number; end: number }> = [];
  const makeTool = (name: string, delayMs: number, parallelSafe: boolean): AgentToolSpec => ({
    name,
    description: name,
    parallelSafe,
    run: async (args) => {
      const start = Date.now();
      await new Promise((resolveWait) => setTimeout(resolveWait, delayMs));
      intervals.push({ name: `${name}-${String(args.tag)}`, start, end: Date.now() });
      return { content: `${name}-${String(args.tag)}` };
    },
  });

  let round = 0;
  await runAgentLoop({
    model: {
      async complete(): Promise<AgentModelResponse> {
        round += 1;
        if (round === 1) {
          return {
            content: null,
            toolCalls: [
              { id: "c1", name: "read", arguments: '{"tag":"r1"}' },
              { id: "c2", name: "write", arguments: '{"tag":"w1"}' },
              { id: "c3", name: "read", arguments: '{"tag":"r2"}' },
            ],
          };
        }
        return { content: "done", toolCalls: [] };
      },
    },
    tools: [makeTool("read", 40, true), makeTool("write", 40, false)],
    messages: [{ role: "user", content: "barrier" }],
    maxRounds: 2,
  });

  const r1 = intervals.find((entry) => entry.name === "read-r1")!;
  const w1 = intervals.find((entry) => entry.name === "write-w1")!;
  const r2 = intervals.find((entry) => entry.name === "read-r2")!;
  assert.ok(w1.start >= r1.end, `unsafe write must start after first read ends: w.start=${w1.start} r1.end=${r1.end}`);
  assert.ok(r2.start >= w1.end, `read after unsafe write must start after write ends: r2.start=${r2.start} w.end=${w1.end}`);
});

test("per-call safe group breaks on unsafe middle item and resumes after it", async () => {
  const active = new Set<string>();
  let maxActive = 0;
  let overlapsWithBarrier = 0;
  const tool = loopTool("dispatch_task", async (args) => {
    const label = String(args.label);
    active.add(label);
    maxActive = Math.max(maxActive, active.size);
    if (label !== "w" && active.has("w")) overlapsWithBarrier += 1;
    await new Promise((resolveWait) => setTimeout(resolveWait, 30));
    active.delete(label);
    return label;
  }, isDispatchParallelSafe);

  let round = 0;
  await runAgentLoop({
    model: {
      async complete(): Promise<AgentModelResponse> {
        round += 1;
        if (round === 1) {
          const specs = [
            { id: "c1", label: "r1", responsibility: "read" },
            { id: "c2", label: "r2", responsibility: "read" },
            { id: "c3", label: "w", responsibility: "write" },
            { id: "c4", label: "r3", responsibility: "read" },
          ];
          return {
            content: null,
            toolCalls: specs.map((item) => ({
              id: item.id,
              name: "dispatch_task",
              arguments: JSON.stringify({ label: item.label, responsibility: item.responsibility }),
            })),
          };
        }
        return { content: "done", toolCalls: [] };
      },
    },
    tools: [tool],
    messages: [{ role: "user", content: "batch" }],
    maxRounds: 2,
  });

  assert.equal(overlapsWithBarrier, 0, "neither trailing read may overlap the unsafe write barrier");
  assert.ok(maxActive >= 2, "the leading safe read group should still run concurrently");
});

/**
 * In-process OpenAI-compatible endpoint that drives native workers through a
 * single `write_file` call per run and records overlapping write windows.
 * 进程内 OpenAI 兼容端点：驱动原生 Worker 每次执行一次 `write_file`，并记录写入窗口重叠情况。
 */
async function startWorkerModelServer(t: TestContext, readSeedFile: string): Promise<{
  baseUrl: string;
  metrics: { maxActiveRuns: number; overlappingRuns: number; writeFileOfferedOnRead: boolean };
}> {
  let activeCalls = 0;
  const activeTargets: string[] = [];
  const metrics = { maxActiveRuns: 0, overlappingRuns: 0, writeFileOfferedOnRead: false };

  const server: Server = createServer(async (request, response) => {
    if (request.url !== "/v1/chat/completions") {
      response.writeHead(404);
      response.end();
      return;
    }
    let raw = "";
    for await (const chunk of request) raw += String(chunk);
    const body = JSON.parse(raw) as {
      messages: Array<{ role: string; content?: unknown }>;
      tools?: Array<{ function?: { name?: string } }>;
    };
    const serialized = JSON.stringify(body.messages);
    const match = /TARGET=(\/[^\s"]+)/.exec(serialized);
    const target = match?.[1];
    const hasToolResult = body.messages.some((message) => message.role === "tool");
    const offeredNames = (body.tools ?? []).map((tool) => tool.function?.name);
    if (offeredNames.some((name) => name?.startsWith("write_file")) && body.messages.some((m) => JSON.stringify(m.content).includes("read-only step"))) {
      metrics.writeFileOfferedOnRead = true;
    }

    if (!hasToolResult) {
      if (target !== undefined) {
        for (const otherTarget of activeTargets) {
          if (otherTarget === target) metrics.overlappingRuns += 1;
        }
        activeTargets.push(target);
      }
      activeCalls += 1;
      metrics.maxActiveRuns = Math.max(metrics.maxActiveRuns, activeCalls);
      await new Promise((resolveWait) => setTimeout(resolveWait, 300));
      activeCalls -= 1;
      if (target !== undefined) activeTargets.splice(activeTargets.indexOf(target), 1);
      const writeToolName = offeredNames.find((name) => name?.startsWith("write_file"));
      const readToolName = offeredNames.find((name) => name?.startsWith("read_file"));
      if (writeToolName === undefined || target === undefined) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({
          choices: [{
            message: {
              role: "assistant",
              content: null,
              ...(readToolName === undefined ? {} : {
                tool_calls: [{
                  id: "tc-read",
                  type: "function",
                  function: { name: readToolName, arguments: JSON.stringify({ path: readSeedFile }) },
                }],
              }),
            },
            finish_reason: readToolName === undefined ? "stop" : "tool_calls",
          }],
        }));
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        choices: [{
          message: {
            role: "assistant",
            content: null,
            tool_calls: [{
              id: "tc-write",
              type: "function",
              function: { name: writeToolName, arguments: JSON.stringify({ path: target, content: `payload for ${target}\n` }) },
            }],
          },
          finish_reason: "tool_calls",
        }],
      }));
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: `finished ${target ?? "task"}` }, finish_reason: "stop" }] }));
  });

  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Fake model server failed to bind.");
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  });
  return { baseUrl: `http://127.0.0.1:${address.port}`, metrics };
}

async function runParallelDispatches(
  t: TestContext,
  inputs: Array<Record<string, unknown>>,
): Promise<{ results: Array<Record<string, unknown>>; maxConcurrentRuns: number; overlappingSameFile: number; writeFileOfferedOnRead: boolean }> {
  const dataDirectory = await tempDir(t, "review-home-");
  const workspacePath = await tempDir(t, "review-ws-");
  const readSeedFile = join(workspacePath, "seed.txt");
  await writeFile(readSeedFile, "seed contents\n", "utf8");
  await writeFile(join(dataDirectory, "config.json"), JSON.stringify({ version: 1, maxConcurrentWorkers: 4 }), "utf8");
  const { baseUrl, metrics } = await startWorkerModelServer(t, readSeedFile);
  pinEnv(t, {
    CLONE_AI_NATIVE_MODEL: "review-test-model",
    CLONE_AI_NATIVE_BASE_URL: baseUrl,
    CLONE_AI_NATIVE_API_KEY: undefined,
    CLONE_AI_NATIVE_MAX_ROUNDS: "4",
  });

  const tool = dispatchTaskTool({ dataDirectory, workspacePath });
  let round = 0;
  const loopResult = await runAgentLoop({
    model: {
      async complete(): Promise<AgentModelResponse> {
        round += 1;
        if (round === 1) {
          return {
            content: null,
            toolCalls: inputs.map((input, index) => ({ id: `call-${index + 1}`, name: "dispatch_task", arguments: JSON.stringify(input) })),
          };
        }
        return { content: "all done", toolCalls: [] };
      },
    },
    tools: [{
      name: "dispatch_task",
      description: tool.description,
      isParallelSafe: isDispatchParallelSafe,
      run: async (args, context) => {
        const out = await tool.execute(context.toolCallId, args);
        return { content: String(out.content[0]?.text ?? "{}") };
      },
    }],
    messages: [{ role: "user", content: "run dispatched tasks" }],
    maxRounds: 2,
  });

  const results = loopResult.messages
    .filter((message) => message.role === "tool")
    .map((message) => JSON.parse(String(message.content)) as Record<string, unknown>);
  return {
    results,
    maxConcurrentRuns: metrics.maxActiveRuns,
    overlappingSameFile: metrics.overlappingRuns,
    writeFileOfferedOnRead: metrics.writeFileOfferedOnRead,
  };
}

test("dispatchTaskTool end-to-end: write dispatches stay serial after live A/B showed no gain", async (t) => {
  const root = await tempDir(t, "review-files-");
  const fileA = join(root, "a.md");
  const fileB = join(root, "b.md");

  const disjoint = await runParallelDispatches(t, [
    {
      objective: `Write TARGET=${fileA}`,
      acceptanceCriteria: [`${fileA} exists`],
      responsibility: "write",
      writePaths: [fileA],
      workerBrief: `Write TARGET=${fileA} with write_file.`,
    },
    {
      objective: `Write TARGET=${fileB}`,
      acceptanceCriteria: [`${fileB} exists`],
      responsibility: "write",
      writePaths: [fileB],
      workerBrief: `Write TARGET=${fileB} with write_file.`,
    },
  ]);
  assert.deepEqual(disjoint.results.map((item) => item.status), ["completed", "completed"], JSON.stringify(disjoint.results));
  // Write dispatch_task calls stay serial (live write dispatches gave no speedup and duplicated work).
  // 写 dispatch_task 调用保持串行（实模型写派发并发无提速且重复工作）。
  assert.equal(disjoint.maxConcurrentRuns, 1, "write dispatch_task calls stay serial even with writePaths");
  assert.match(await readFile(fileA, "utf8"), /payload for/);
  assert.match(await readFile(fileB, "utf8"), /payload for/);

  const shared = join(root, "shared.md");
  const sameFile = await runParallelDispatches(t, [
    {
      objective: `Write first TARGET=${shared}`,
      acceptanceCriteria: [`${shared} exists`],
      responsibility: "write",
      writePaths: [shared],
      workerBrief: `Write TARGET=${shared} with write_file.`,
    },
    {
      objective: `Write second TARGET=${shared}`,
      acceptanceCriteria: [`${shared} exists`],
      responsibility: "write",
      writePaths: [shared],
      workerBrief: `Write TARGET=${shared} with write_file.`,
    },
  ]);
  assert.deepEqual(sameFile.results.map((item) => item.status), ["completed", "completed"], JSON.stringify(sameFile.results));
  assert.equal(sameFile.maxConcurrentRuns, 1, "same-file write dispatches must serialize on the Kernel write lease");
  assert.equal(sameFile.overlappingSameFile, 0);
});

test("dispatch_task read with writePaths stays read_only in Kernel and native worker gets no write tool", async (t) => {
  const root = await tempDir(t, "review-readonly-");
  const target = join(root, "should-not-exist.md");
  const plan = buildResponsibilityPlan({
    query: "modify a file",
    responsibility: "read",
    executorId: "worker",
    writePaths: [target],
  });
  assert.equal(plan.steps[0]?.risk, "read_only");
  assert.equal(plan.steps[0]?.scopes, undefined);

  const run = await runParallelDispatches(t, [{
    objective: "Inspect the seed note",
    acceptanceCriteria: ["report what is present"],
    responsibility: "read",
    writePaths: [target],
    workerBrief: "Inspect the seed note only; never write.",
  }]);
  assert.equal(run.results[0]?.status, "completed", JSON.stringify(run.results));
  assert.equal(run.writeFileOfferedOnRead, false, "a read responsibility dispatch must never offer write tools");
  assert.equal(await readFile(target, "utf8").catch(() => "missing"), "missing");
});

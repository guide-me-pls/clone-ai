import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runAgentLoop } from "../src/agent/loop.ts";
import { NativeAgentWorker, type NativeToolSpec } from "../src/workers/native-agent-worker.ts";
import { createConfiguredNativeWorker, fileTools, readNativeWorkerEnvironment } from "../src/workers/native-worker-factory.ts";
import { OpenAiCompatibleClient, parseArguments, parseUsage, systemPrompt } from "../src/workers/openai-compatible-client.ts";
import { createBuiltInProviderRegistry } from "../src/workers/provider-catalog.ts";
import type { ExecutionEvent } from "../src/core/contracts.ts";
import { pinEnv } from "./helpers/pinned-env.ts";

test("configuration is explicit and never guessed", () => {
  assert.deepEqual(readNativeWorkerEnvironment({}, "/tmp"), { workspace: "/tmp" });
  assert.equal(createConfiguredNativeWorker({}, "/tmp"), undefined);
  const configured = readNativeWorkerEnvironment({ CLONE_AI_NATIVE_MODEL: "m", CLONE_AI_NATIVE_BASE_URL: "http://x" }, "/tmp");
  assert.equal(configured.model, "m");
  assert.equal(configured.baseUrl, "http://x");
  // The repair budget is owner-controlled and a malformed value is ignored.
  // 修复预算由所有者控制，非法值会被忽略。
  assert.equal(readNativeWorkerEnvironment({ CLONE_AI_NATIVE_MAX_ROUNDS: "24" }, "/tmp").maxRounds, 24);
  assert.equal(readNativeWorkerEnvironment({ CLONE_AI_NATIVE_MAX_ROUNDS: "0" }, "/tmp").maxRounds, undefined);
  assert.equal(readNativeWorkerEnvironment({ CLONE_AI_NATIVE_MAX_ROUNDS: "1.5" }, "/tmp").maxRounds, undefined);
  assert.equal(readNativeWorkerEnvironment({ CLONE_AI_NATIVE_MAX_ROUNDS: "many" }, "/tmp").maxRounds, undefined);
  // A completion cap is likewise owner-controlled and malformed values are ignored.
  // 单次补全上限同样由所有者控制，非法值被忽略。
  assert.equal(readNativeWorkerEnvironment({ CLONE_AI_NATIVE_MAX_TOKENS: "16000" }, "/tmp").maxTokens, 16000);
  assert.equal(readNativeWorkerEnvironment({ CLONE_AI_NATIVE_MAX_TOKENS: "-1" }, "/tmp").maxTokens, undefined);
});

test("a configured completion cap reaches the provider request", async () => {
  let body: Record<string, unknown> | undefined;
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    body = JSON.parse(String(init.body)) as Record<string, unknown>;
    return new Response(JSON.stringify({ choices: [{ message: { content: "ok", tool_calls: [] } }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  const client = new OpenAiCompatibleClient({ baseUrl: "http://gateway", model: "m", fetchImpl, maxTokens: 16000 });
  await client.complete({
    messages: [{ role: "user", content: "x" }],
    tools: [],
    signal: new AbortController().signal,
  });
  assert.equal(body?.max_tokens, 16000);
});

test("the Worker replays private provider continuation after a tool call", async () => {
  const deltas: string[] = [];
  let calls = 0;
  const fetchImpl: typeof fetch = async (_url, init) => {
    calls += 1;
    if (calls === 1) return Response.json({ choices: [{
      message: { content: null, reasoning_content: "synthetic continuation", tool_calls: [{ id: "c1", function: { name: "lookup", arguments: "{}" } }] },
      finish_reason: "tool_calls",
    }] });
    const { messages } = JSON.parse(String(init?.body));
    assert.equal(messages[1].reasoning_content, "synthetic continuation");
    assert.equal(messages[2].tool_call_id, "c1");
    return Response.json({ choices: [{ message: { content: "Checked." }, finish_reason: "stop" }] });
  };
  const result = await runAgentLoop({
    model: new OpenAiCompatibleClient({ baseUrl: "http://gateway", model: "m", fetchImpl }),
    messages: [{ role: "user", content: "Check the fixture." }],
    tools: [{ name: "lookup", description: "Read the fixture", run: async () => ({ content: "fixture found" }) }],
    onDelta: (delta) => deltas.push(delta),
    maxRounds: 3,
  });
  assert.equal(result.terminalReason, "completed");
  assert.equal(result.reply, "Checked.");
  assert.deepEqual(deltas, ["Checked."]);
  assert.equal(calls, 2);
});

test("the client sends neutral messages and returns tool calls and usage", async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const reply = {
    choices: [{
      message: {
        content: null,
        tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: "{\"path\":\"a.txt\"}" } }],
      },
    }],
    usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14, prompt_tokens_details: { cached_tokens: 2 } },
  };
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    return new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;

  const client = new OpenAiCompatibleClient({ baseUrl: "http://gateway", model: "m", fetchImpl });
  const result = await client.complete({
    messages: [
      { role: "system", content: "system" },
      { role: "user", content: "read a.txt" },
    ],
    tools: [{ name: "read_file", description: "read", parameters: { type: "object", properties: { path: { type: "string" } } }, run: async () => ({ content: "" }) }],
    signal: new AbortController().signal,
  });
  assert.deepEqual(result.toolCalls, [{ id: "c1", name: "read_file", arguments: '{"path":"a.txt"}' }]);
  assert.deepEqual(result.usage, { inputTokens: 10, outputTokens: 4, totalTokens: 14, cachedInputTokens: 2 });
  assert.equal(bodies.length, 1);
  const body = bodies[0] as { messages: Array<{ role: string }>; tools: Array<{ function: { name: string } }> };
  assert.equal(body.messages[0]!.role, "system");
  assert.equal(body.tools[0]!.function.name, "read_file");
});

test("an aborted request never reaches fetch", async () => {
  const controller = new AbortController();
  controller.abort();
  let fetched = false;
  const client = new OpenAiCompatibleClient({
    baseUrl: "http://gateway",
    model: "m",
    fetchImpl: (async () => { fetched = true; return new Response("", { status: 200 }); }) as unknown as typeof fetch,
  });
  await assert.rejects(
    () => client.complete({ messages: [], tools: [], signal: controller.signal }),
    /cancelled/,
  );
  assert.equal(fetched, false);
});

test("argument parsing tolerates a provider that sends prose or nothing", () => {
  assert.deepEqual(parseArguments(""), {});
  assert.deepEqual(parseArguments("not json"), {});
  assert.deepEqual(parseArguments("[1,2]"), {});
  assert.deepEqual(parseArguments('{"a":1}'), { a: 1 });
});

test("usage parsing accepts both provider shapes and never invents numbers", () => {
  assert.deepEqual(parseUsage({ prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 }), { inputTokens: 10, outputTokens: 4, totalTokens: 14 });
  assert.deepEqual(parseUsage({ input_tokens: 7, output_tokens: 3, cache_read_input_tokens: 2 }), { inputTokens: 7, outputTokens: 3, cachedInputTokens: 2 });
  assert.equal(parseUsage({}), undefined);
  assert.equal(parseUsage(null), undefined);
});

test("a provider without a usage block stays unpriced", async () => {
  const fetchImpl = (async () => new Response(JSON.stringify({ choices: [{ message: { content: "ok", tool_calls: [] } }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  })) as unknown as typeof fetch;
  const client = new OpenAiCompatibleClient({ baseUrl: "http://gateway", model: "m", fetchImpl });
  const result = await client.complete({
    messages: [{ role: "user", content: "x" }],
    tools: [],
    signal: new AbortController().signal,
  });
  assert.equal(result.content, "ok");
  assert.equal(result.usage, undefined);
});

test("the native provider is registered, identity follows the agent, and external roles are refused", async (t) => {
  const registry = createBuiltInProviderRegistry();
  const definition = registry.get("native");
  assert.ok(definition);
  assert.equal(registry.supportsRole("native", "draft"), true);
  assert.equal(registry.supportsRole("native", "external"), false);

  // Both states are pinned through one snapshot, so the restore lands on the values from before the test.
  // 两种状态都通过同一份快照固定，因此恢复落在测试开始前的值上。
  const pin = pinEnv(t, { CLONE_AI_NATIVE_MODEL: undefined, CLONE_AI_NATIVE_BASE_URL: undefined });
  assert.throws(() => definition!.createAdapter({
    agentId: "agent-1",
    role: "draft",
    workCapabilities: ["drafting", "filesystem_write"],
    dataDirectory: "/tmp",
  }), /CLONE_AI_NATIVE_MODEL/);

  pin({ CLONE_AI_NATIVE_MODEL: "test-model", CLONE_AI_NATIVE_BASE_URL: "http://127.0.0.1:1" });
  const adapter = definition!.createAdapter({
    agentId: "agent-1",
    role: "draft",
    workCapabilities: ["drafting", "filesystem_write"],
    dataDirectory: "/tmp",
  });
  assert.equal(adapter.id, "agent-1");
  assert.equal(adapter.providerId, "native");
  const capabilities = await adapter.capabilities();
  assert.deepEqual(capabilities.work, ["drafting", "filesystem_write"]);
});

test("edit_file replaces one exact excerpt and refuses ambiguity or a fragment", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-edit-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "app.js");
  await writeFile(file, "const a = 1;\nconst target = 2;\nconst c = 3;\n");
  const edit = fileTools().find((tool) => tool.name === "edit_file");
  assert.ok(edit, "the native worker must offer edit_file");

  const ok = await edit.run(
    { name: "edit_file", input: { path: "app.js", old_text: "const target = 2;", new_text: "const target = 42;" } },
    { workspace: directory },
  );
  assert.equal(ok.isError, undefined);
  assert.match(await readFile(file, "utf8"), /const target = 42;/);

  const missing = await edit.run(
    { name: "edit_file", input: { path: "app.js", old_text: "not in the file", new_text: "x" } },
    { workspace: directory },
  );
  assert.equal(missing.isError, true);
  assert.match(missing.output, /not present/);

  const ambiguous = await edit.run(
    { name: "edit_file", input: { path: "app.js", old_text: "const", new_text: "let" } },
    { workspace: directory },
  );
  assert.equal(ambiguous.isError, true);
  assert.match(ambiguous.output, /more than once/);

  // A fragment smuggled through edit_file must not be able to replace the file.
  // 通过 edit_file 偷运的片段不得替换整个文件。
  const whole = await readFile(file, "utf8");
  const fragment = await edit.run(
    { name: "edit_file", input: { path: "app.js", old_text: whole, new_text: "x" } },
    { workspace: directory },
  );
  assert.equal(fragment.isError, true);
  assert.match(fragment.output, /looks like a fragment/);
  assert.equal(await readFile(file, "utf8"), whole);
});

test("write_file creates a file but refuses to replace an existing one", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-write-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const write = fileTools({ writeFileMode: "refuse-existing" }).find((tool) => tool.name === "write_file");
  assert.ok(write);

  const created = await write.run(
    { name: "write_file", input: { path: "new.js", content: "const a = 1;\n" } },
    { workspace: directory },
  );
  assert.equal(created.isError, undefined);
  assert.equal(await readFile(join(directory, "new.js"), "utf8"), "const a = 1;\n");

  // An existing file must be changed through edit_file, so a one-line fix cannot
  // become a whole-file fragment.
  // 已有文件必须通过 edit_file 修改，使一行修复不会变成整文件片段。
  const replaced = await write.run(
    { name: "write_file", input: { path: "new.js", content: "x" } },
    { workspace: directory },
  );
  assert.equal(replaced.isError, true);
  assert.match(replaced.output, /use edit_file/);
  assert.equal(await readFile(join(directory, "new.js"), "utf8"), "const a = 1;\n");
});

test("write_file replaces an existing file by default, because ordinary tasks regenerate files", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-write-overwrite-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const write = fileTools().find((tool) => tool.name === "write_file");
  assert.ok(write);
  await write.run({ name: "write_file", input: { path: "report.md", content: "first" } }, { workspace: directory });
  const replaced = await write.run({ name: "write_file", input: { path: "report.md", content: "second" } }, { workspace: directory });
  assert.equal(replaced.isError, undefined);
  assert.equal(await readFile(join(directory, "report.md"), "utf8"), "second");
});

test("the system prompt names the offered tools and the boundary", () => {
  const tools: NativeToolSpec[] = fileTools();
  // `undefined` is the no-brief path; a brief would make the main-agent text
  // the first thing the worker reads.
  // `undefined` 是无简报路径；有简报时主 Agent 的文本会成为 Worker 读到的第一段内容。
  const prompt = systemPrompt(undefined, tools);
  assert.match(prompt, /read_file, list_directory, write_file/);
  assert.match(prompt, /Reads may reach any readable location/);
  assert.match(prompt, /write is refused unless the path is inside a write root granted/);
  // A summary without a successful write is a failure, so the loop cannot end
  // on a claim of work that never reached the workspace.
  // 没有成功写入的总结就是失败，因此循环不能以“声称做了但其实没落盘”结束。
  assert.match(prompt, /Never answer with a summary that claims work you did not perform/);
});

test("the worker reports exact usage through the shared kernel", async () => {
  const worker = new NativeAgentWorker({
    id: "n",
    label: "N",
    createClient: () => ({
      async complete() {
        return { content: "done", toolCalls: [], usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } };
      },
    }),
    tools: [],
  });
  const workspace = await mkdtemp(join(tmpdir(), "clone-ai-native-count-"));
  const events: ExecutionEvent[] = [];
  for await (const event of worker.execute({
    run: { id: "r", taskId: "t", status: "running", createdAt: "", updatedAt: "" },
    task: { id: "t", triggerId: "x", title: "t", objective: "x", acceptanceCriteria: [], createdAt: "" },
    step: { id: "s", title: "s", instructions: "x", risk: "read_only", acceptanceCriteria: [], scopes: [] },
    executor: { agentId: "n", providerId: "n" },
    workspacePath: workspace,
  })) {
    events.push(event);
  }
  await rm(workspace, { recursive: true, force: true });
  const completed = events.find((event) => event.type === "completed");
  assert.ok(completed?.type === "completed");
  assert.equal(completed.usage?.totalTokens, 15);
  assert.equal(completed.usage?.modelCalls, 1);
  assert.ok(events.some((event) => event.type === "session_started"));
});

// The doc_translate replay's plan-docs Worker failed with "The operation was
// aborted due to timeout" after the laptop slept while a model request was in
// flight: AbortSignal.timeout counts wall-clock time.
// doc_translate 回放的 plan-docs Worker 因 “The operation was aborted due to timeout”
// 失败：合盖时模型请求在途，而 AbortSignal.timeout 按墙钟计时。
test("a worker request timeout does not fire across a machine sleep", async (t) => {
  const realNow = Date.now;
  let offset = 0;
  t.mock.method(Date, "now", () => realNow() + offset);
  let aborted = false;
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    return await new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => resolve(new Response(JSON.stringify({ choices: [{ message: { content: "ok", tool_calls: [] } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })), 60);
      init?.signal?.addEventListener("abort", () => {
        aborted = true;
        clearTimeout(timer);
        reject(init.signal?.reason ?? new Error("aborted"));
      });
    });
  }) as typeof fetch;
  const client = new OpenAiCompatibleClient({ baseUrl: "http://gateway", model: "m", fetchImpl, timeoutMs: 40 });
  const replyPromise = client.complete({ messages: [{ role: "user", content: "x" }], tools: [], signal: new AbortController().signal });
  // The machine sleeps past the timeout while the request is in flight.
  // 请求在途时机器休眠超过超时。
  offset = 120_000;
  const reply = await replyPromise;
  assert.equal(reply.content, "ok");
  assert.equal(aborted, false);
});

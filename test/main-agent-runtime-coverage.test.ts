/**
 * The native Main Agent's turn ledger, routing and history, read as a
 * module. Each test was written from one mutation survivor and fails when
 * that single token is swapped.
 *
 * 把原生主 Agent 的回合台账、路由与历史当作一个整体来读。每个测试都来自一个变异存活者，
 * 在那个 token 被替换时失败。
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { CloneConfigStore } from "../src/config/clone-config.ts";
import { resolveClonePaths } from "../src/config/clone-home.ts";
import { createRuntimeAssembly } from "../src/core/runtime-factory.ts";
import { createJournalStore } from "../src/core/sqlite-journal.ts";
import type { AgentMessage } from "../src/agent/loop.ts";
import { routeTask } from "../src/main-agent/agent-router.ts";
import { routeConversation } from "../src/main-agent/conversation-router.ts";
import { compactTranscript, COMPACTION_PREAMBLE } from "../src/main-agent/context-window.ts";
import type { WorkerDescriptor } from "../src/main-agent/dispatch-contracts.ts";
import { JournalDispatchRecorder } from "../src/main-agent/dispatch-recorder.ts";
import { mainAgentSessionDirectory, searchHistory } from "../src/main-agent/conversation-history.ts";
import { searchOwnerHistory } from "../src/main-agent/history-search.ts";
import { classifyIntent } from "../src/main-agent/intent-classifier.ts";
import {
  readNativeMainAgentEndpoint,
  readPersistedMainAgentEndpoint,
  runNativeMainAgentTurn,
} from "../src/main-agent/native-runtime.ts";
import { OwnerQuestionBroker } from "../src/main-agent/owner-questions.ts";
import { appendMainAgentTurnRecord, beginMainAgentTurn, finishMainAgentTurn, observeMainAgentSession, readMainAgentTurnRecords, recordMainAgentTurnInterrupted, TOOL_INPUT_LIMIT, TURN_TEXT_LIMIT } from "../src/main-agent/turn-audit.ts";
import type { MemoryContext } from "../src/main-agent/dispatch-contracts.ts";

async function scratch(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-runtime-coverage-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  return directory;
}

function sseResponse(chunks: unknown[]): Response {
  const body = `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** A worker that can do every kind of work unless a test says otherwise. 能做每一种工作的 Worker，除非测试另有说明。 */
/** The ids of the runs in the journal right now. 此刻 Journal 里所有 Run 的 id。 */
async function runsIn(dataDirectory: string): Promise<string[]> {
  const other = await createRuntimeAssembly({ dataDirectory, workspacePath: dataDirectory });
  try {
    return other.runtime.listRuns().map((run) => run.id);
  } finally {
    other.close();
  }
}

function worker(overrides: Partial<WorkerDescriptor> & { id: string }): WorkerDescriptor {
  return {
    providerId: overrides.id,
    description: "",
    roles: ["coding", "review", "research", "planning", "operations"],
    capabilities: ["implementation", "review", "research", "drafting", "external_action"],
    priority: 0,
    enabled: true,
    installed: true,
    ...overrides,
  };
}

/** What the routing decision says, without its time and its echo of the request. 路由决定说了什么，不含时间与对请求的回显。 */
function decisionOf(result: { status: string; decision?: object }): unknown {
  const decision = result.decision as Record<string, unknown> | undefined;
  assert.ok(decision);
  return Object.fromEntries(["selectedAgentId", "source", "matchedRuleIds", "usedMemoryIds", "reason"].map((key) => [key, decision[key]]));
}

test("a worker that can do the work is still chosen when no role names that kind of work", () => {
  // Role rules narrow the field first. When no worker carries the role, the
  // field stays every eligible worker instead of becoming empty.
  // 角色规则先收窄候选。没有 Worker 承担这个角色时，候选仍是所有合格的 Worker，而不是变成空集。
  const intent = classifyIntent("你好", { knownAgentIds: [] });
  assert.equal(intent.kind, "direct");

  const result = routeTask({
    taskId: "task-direct",
    intent,
    workers: [worker({ id: "only-worker", roles: ["coding"], capabilities: ["direct_response"] })],
  });

  assert.equal(result.status, "selected");
  assert.deepEqual(decisionOf(result), {
    selectedAgentId: "only-worker",
    source: "rule",
    matchedRuleIds: [],
    usedMemoryIds: [],
    reason: "only-worker is the highest-priority worker with the required capabilities.",
  });
});

test("a remembered outcome with no verdict does not count against the worker", () => {
  // A note that a worker merely started something is neither a success nor a
  // failure. It must not cancel a recorded success beside it.
  // 一条"某 Worker 开始处理"的记录既不是成功也不是失败，不能抵消它旁边一次记录在案的成功。
  const memory: MemoryContext = {
    summary: "背景事实",
    sourceMemoryIds: ["mem-ok", "mem-neutral"],
    evidence: [
      { id: "mem-ok", kind: "agent_outcome", summary: "pi-agent 修复 TypeScript 错误成功，测试通过" },
      { id: "mem-neutral", kind: "agent_outcome", summary: "pi-agent 开始处理部署" },
    ],
  };
  const intent = classifyIntent("修复 TypeScript 错误并运行测试", { knownAgentIds: ["pi-agent", "codex"] });

  const result = routeTask({
    taskId: "task-memory",
    intent,
    workers: [worker({ id: "codex", priority: 100 }), worker({ id: "pi-agent" })],
    memory,
  });

  assert.equal(result.status, "selected");
  assert.deepEqual(decisionOf(result), {
    selectedAgentId: "pi-agent",
    source: "memory",
    matchedRuleIds: ["role:coding"],
    usedMemoryIds: ["mem-ok", "mem-neutral"],
    reason: "Past outcomes favour pi-agent for coding work.",
  });
});

test("a later row of the same standing replaces the earlier one for a turn", async (t) => {
  // A turn that is interrupted can get two "interrupted" rows: the client
  // gives up while the runtime is still unwinding. The later row is the
  // closer one to what happened, so it is the one the transcript shows.
  // 被中断的回合可能有两行"已中断"：客户端放弃时运行时仍在收尾。后一行更接近实际发生的
  // 事情，因此转录显示的是它。
  const directory = await scratch(t);
  const turn = await beginMainAgentTurn({ dataDirectory: directory, text: "long work", source: "companion", turnId: "turn-stopped" });
  await recordMainAgentTurnInterrupted(directory, { turnId: "turn-stopped", text: "long work", error: "client gave up" });
  await finishMainAgentTurn(turn, { status: "interrupted", error: "The runtime stopped the turn." });

  const records = await readMainAgentTurnRecords(directory);
  assert.equal(records.length, 1);
  assert.equal(records[0]?.status, "interrupted");
  assert.equal(records[0]?.error, "The runtime stopped the turn.");
});

test("the session observer ignores an event that is not an object", async (t) => {
  // A null or malformed event from the session must not break the turn it
  // is only observing.
  // 会话发出的 null 或畸形事件不能弄坏它只是在观察的那个回合。
  const directory = await scratch(t);
  const turn = await beginMainAgentTurn({ dataDirectory: directory, text: "work", source: "cli", turnId: "turn-observed" });
  let emit: (event: unknown) => void = () => undefined;
  observeMainAgentSession({ subscribe(callback: (event: unknown) => void) { emit = callback; return undefined; } }, turn);

  assert.doesNotThrow(() => emit(null));
  assert.doesNotThrow(() => emit("not an object"));
  assert.equal(turn.toolCalls.length, 0);
});

test("which worker runs which step is journaled, and nothing is written for no assignment", async (t) => {
  // The task-level decision says who was authorised; this event says how
  // the plan was divided. Without it the owner cannot reconcile a dispatch
  // with the workers that actually ran.
  // 任务级的决定说明谁获得了授权；这条事件说明计划是怎样划分的。没有它，所有者无法把一次
  // 派发与真正运行的 Worker 对上。
  const directory = await scratch(t);
  const journal = createJournalStore(directory);
  t.after(() => (journal as { close?: () => void }).close?.());
  const recorder = new JournalDispatchRecorder(journal);
  const assignments = [{ stepId: "s1", agentId: "worker", reason: "The owner explicitly requested worker for this task." }];

  await recorder.recordStepAssignments("run-1", assignments);
  await recorder.recordStepAssignments("run-2", []);

  const events = (await journal.list()).filter((event) => event.type === "dispatch.steps_assigned");
  assert.deepEqual(events.map((event) => ({ type: event.type, runId: event.runId, payload: event.payload })), [{
    type: "dispatch.steps_assigned",
    runId: "run-1",
    payload: { kind: "dispatch.step_assignments", taskId: "run-1", assignments },
  }]);
});

test("a history excerpt ends where the entry ends, and says so when it was cut", async (t) => {
  // The ellipsis tells the model that there is more to read. One added to an
  // excerpt that already reaches the end of the entry sends it looking for
  // nothing.
  // 省略号告诉模型还有可读的内容。加在已经到条目末尾的摘录上，会让它去找并不存在的东西。
  const directory = await scratch(t);
  const sessionDirectory = mainAgentSessionDirectory(directory);
  await mkdir(sessionDirectory, { recursive: true });
  const line = (id: string, text: string): string => JSON.stringify({
    type: "message", id, parentId: null, timestamp: "2026-01-01T00:00:00.000Z",
    message: { role: "user", content: [{ type: "text", text }] },
  });
  await writeFile(join(sessionDirectory, "session-a.jsonl"), `${[
    line("e1", "可恢复的内容"),
    line("e2", `风险评审 ${"细节".repeat(400)}`),
  ].join("\n")}\n`, "utf8");

  const whole = await searchHistory(directory, "可恢复的内容");
  assert.equal(whole.length, 1);
  assert.equal(whole[0]?.excerpt, "可恢复的内容");

  const cut = await searchHistory(directory, "风险评审");
  assert.equal(cut.length, 1);
  assert.match(cut[0]?.excerpt ?? "", /…$/);

  // A match at the very first character is still a match: the excerpt is the
  // window around it and says that the entry goes on.
  // 落在第一个字符上的匹配仍然是匹配：摘录是它附近的窗口，并说明条目还有后文。
  await writeFile(join(sessionDirectory, "session-b.jsonl"), `${line("e1", `needle${"x".repeat(400)}`)}\n`, "utf8");
  const first = await searchHistory(directory, "needle");
  assert.equal(first.length, 1);
  assert.match(first[0]?.excerpt ?? "", /^needle/);
  assert.match(first[0]?.excerpt ?? "", /…$/);
});

test("a tool result stored on a message part is still searchable", async (t) => {
  // The search must reach everything the owner and the agent exchanged,
  // including what a tool answered, wherever the old session format put it.
  // 检索必须触及所有者与 Agent 交换过的一切，包括工具的回答，无论旧会话格式把它放在哪里。
  const directory = await scratch(t);
  const sessionDirectory = mainAgentSessionDirectory(directory);
  await mkdir(sessionDirectory, { recursive: true });
  await writeFile(join(sessionDirectory, "session-a.jsonl"), `${JSON.stringify({
    type: "message", id: "e1", parentId: null, timestamp: "2026-01-01T00:00:00.000Z",
    message: { role: "tool", content: [{ type: "tool_result", content: "部署脚本的超时是 90 秒" }] },
  })}\n`, "utf8");

  const excerpts = await searchHistory(directory, "部署脚本 超时");

  assert.equal(excerpts.length, 1);
  assert.match(excerpts[0]?.excerpt ?? "", /部署脚本的超时是 90 秒/);
});

test("the old session files are searched from the main conversation and on a global search", async (t) => {
  // Sessions written before the turn ledger exist only in the old files.
  // They belong to the main conversation, and a search across everything
  // must include them from wherever it is issued.
  // 回合台账出现之前的会话只存在于旧文件里。它们属于主对话；跨全部历史的搜索无论从哪里发出
  // 都必须包含它们。
  const directory = await scratch(t);
  const sessionDirectory = mainAgentSessionDirectory(directory);
  await mkdir(sessionDirectory, { recursive: true });
  await writeFile(join(sessionDirectory, "session-a.jsonl"), `${JSON.stringify({
    type: "message", id: "e1", parentId: null, timestamp: "2026-01-01T00:00:00.000Z",
    message: { role: "user", content: [{ type: "text", text: "旧会话里的蓝模板" }] },
  })}\n`, "utf8");
  const legacyHits = async (options: { scope?: "all" | "conversation"; conversationId?: string }): Promise<number> =>
    (await searchOwnerHistory(directory, "蓝模板", options)).hits.filter((hit) => hit.source === "legacy").length;

  assert.equal(await legacyHits({ scope: "all", conversationId: "task-conversation" }), 1, "a global search from a task reaches the old sessions");
  assert.equal(await legacyHits({ scope: "conversation" }), 1, "so does a search of the main conversation");
  assert.equal(await legacyHits({ scope: "conversation", conversationId: "task-conversation" }), 0, "a search inside another conversation does not");
});

test("an endpoint saved in Settings reaches the runtime when the environment is empty", async (t) => {
  // The app started from the Finder has no environment: the saved endpoint
  // is the only one, and its key must come with it.
  // 从 Finder 启动的 App 没有环境变量：保存的端点是唯一的一个，它的密钥必须随之一同生效。
  const directory = await scratch(t);
  await new CloneConfigStore(resolveClonePaths({ dataDirectory: directory })).update({
    mainAgentApiKey: "saved-key",
    mainAgentBaseUrl: "http://saved-gateway",
    mainAgentModel: "saved-model",
  });

  const persisted = await readPersistedMainAgentEndpoint(directory);
  assert.deepEqual(persisted, { model: "saved-model", baseUrl: "http://saved-gateway", apiKey: "saved-key" });
  const { endpoint, missing } = readNativeMainAgentEndpoint({}, persisted);
  assert.deepEqual(missing, []);
  assert.equal(endpoint?.apiKey, "saved-key");
  assert.equal(endpoint?.model, "saved-model");
});

test("a turn the model answered without reporting tokens records no token counts", async (t) => {
  // Zero is "nothing was reported", not a measurement: a report that summed
  // recorded turns would count this one as measured.
  // 零表示"没有报告"，不是一次测量：汇总已记录回合的报告会把它算成已测量。
  const directory = await scratch(t);
  const fetchImpl = (async () => sseResponse([
    { choices: [{ delta: { content: "ok" } }] },
    { choices: [{ delta: {}, finish_reason: "stop" }] },
  ])) as unknown as typeof fetch;

  const result = await runNativeMainAgentTurn({ dataDirectory: directory, text: "quick question", source: "cli", endpoint: { baseUrl: "http://gateway", model: "test-model" }, fetchImpl });

  assert.equal(result.error, undefined);
  const journal = createJournalStore(directory);
  try {
    const usage = (await journal.list()).find((event) => event.type === "usage.recorded")?.payload as Record<string, unknown>;
    assert.equal(usage.source, "main-agent");
    assert.equal(usage.modelCalls, 1);
    assert.equal("totalTokens" in usage, false);
    assert.equal("inputTokens" in usage, false);
    assert.equal("outputTokens" in usage, false);
  } finally {
    (journal as { close?: () => void }).close?.();
  }
});

test("a single earlier turn longer than the character budget is kept, not summarised away", async (t) => {
  // Compaction summarises what no longer fits and keeps the newest turns
  // verbatim. When the history holds one turn, that turn is the newest one:
  // replacing it with a summary would drop the whole conversation.
  // 压缩把放不下的内容摘要，最新的若干轮保留原文。历史只有一轮时，它就是最新的一轮：
  // 用摘要替换它会丢掉整段对话。
  const directory = await scratch(t);
  const text = `question ${"x".repeat(3_000)}`;
  const reply = `answer ${"y".repeat(3_000)}`;
  await appendMainAgentTurnRecord(directory, {
    id: "turn-0", text, status: "completed",
    startedAt: new Date(Date.now() - 60_000).toISOString(),
    completedAt: new Date(Date.now() - 59_000).toISOString(),
    reply,
  });
  let messages: Array<{ role: string; content: unknown }> = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    messages = (JSON.parse(String(init.body)) as { messages: Array<{ role: string; content: unknown }> }).messages;
    return sseResponse([{ choices: [{ delta: { content: "OK." } }] }, { choices: [{ delta: {}, finish_reason: "stop" }] }]);
  }) as unknown as typeof fetch;

  const result = await runNativeMainAgentTurn({
    dataDirectory: directory, text: "one more question", source: "cli",
    endpoint: { baseUrl: "http://gateway", model: "test-model" }, fetchImpl, historyChars: 4_000,
  });

  assert.equal(result.reply, "OK.");
  // The system prompt, then the earlier turn as it happened, then the new question.
  // 系统提示词，然后是原样的前一轮，再是新的问题。
  assert.deepEqual(messages.map((message) => message.role), ["system", "user", "assistant", "user"]);
  assert.equal(messages.some((message) => message.role === "system" && String(message.content).includes("compacted deterministically")), false);
  assert.equal(messages[1]?.content, text);
  assert.equal(messages[2]?.content, reply);
});

test("a choice keeps the explanation it was given, and an empty choice id is no choice", async (t) => {
  // The card shows each choice's explanation under its label. An answer
  // that carries an empty choice id chose nothing: its text is the answer.
  // 卡片在每个选项的标签下显示它的说明。带着空选项 id 的回答什么都没选：它的文本才是回答。
  const broker = new OwnerQuestionBroker();
  t.after(() => broker.closeAll());
  const answer = broker.ask({
    conversationId: "conversation",
    question: "Which report?",
    choices: [{ label: "Quarterly", description: "the last three months" }, { label: "Yearly" }],
  });
  const pending = broker.list()[0];
  assert.ok(pending);

  assert.deepEqual(pending.choices, [
    { id: "choice-1", label: "Quarterly", description: "the last three months" },
    { id: "choice-2", label: "Yearly" },
  ]);
  assert.equal(typeof (await broker.answer(pending.id, { choiceId: "", text: "the monthly one" }))?.id, "string");
  assert.equal((await answer).text, "the monthly one");
});

test("an empty text part adds nothing to what a search reads", async (t) => {
  // A message made of an empty part and a real one reads as the real one:
  // a blank line in front would be shown to the model as part of the entry.
  // 由一个空片段和一个真实片段组成的消息读起来就是那个真实片段：前面的空行会被
  // 模型当成条目的一部分看到。
  const directory = await scratch(t);
  const sessionDirectory = mainAgentSessionDirectory(directory);
  await mkdir(sessionDirectory, { recursive: true });
  await writeFile(join(sessionDirectory, "session-a.jsonl"), `${JSON.stringify({
    type: "message", id: "e1", parentId: null, timestamp: "2026-01-01T00:00:00.000Z",
    message: { role: "user", content: [{ type: "text", text: "" }, { type: "text", text: "可恢复的内容" }] },
  })}\n`, "utf8");

  const excerpts = await searchHistory(directory, "可恢复的内容");

  assert.equal(excerpts.length, 1);
  assert.equal(excerpts[0]?.excerpt, "可恢复的内容");
});

test("the tool an earlier turn called is searchable", async (t) => {
  // The old session format stored a tool call as a part with a name. That
  // name is the only trace of the call in the entry's text, and it is how
  // the model finds the turn in which it called a tool.
  // 旧会话格式把一次工具调用存成带 name 的片段。这个名字是该调用在条目文本里唯一的痕迹，
  // 也是模型找到"它调用某个工具的那一轮"的途径。
  const directory = await scratch(t);
  const sessionDirectory = mainAgentSessionDirectory(directory);
  await mkdir(sessionDirectory, { recursive: true });
  await writeFile(join(sessionDirectory, "session-a.jsonl"), `${JSON.stringify({
    type: "message", id: "e1", parentId: null, timestamp: "2026-01-01T00:00:00.000Z",
    message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "recall_memory", arguments: { query: "x" } }] },
  })}\n`, "utf8");

  const excerpts = await searchHistory(directory, "recall_memory");

  assert.equal(excerpts.length, 1);
  assert.match(excerpts[0]?.excerpt ?? "", /recall_memory/);
});

test("an endpoint variable that is set but empty does not hide the endpoint saved in Settings", () => {
  // An exported-but-empty variable is how a shell profile often leaves a
  // value. Empty means "not set": the saved endpoint is still the one to use.
  // 导出了却为空的变量是 shell 配置里常见的情况。空就是"没有设置"：保存的端点仍是该用的那个。
  const saved = { baseUrl: "http://saved-gateway", model: "saved-model", apiKey: "saved-key" };

  const { endpoint, missing } = readNativeMainAgentEndpoint({ CLONE_AI_NATIVE_API_KEY: "", CLONE_AI_NATIVE_BASE_URL: "  ", CLONE_AI_NATIVE_MODEL: "" }, saved);

  assert.deepEqual(missing, []);
  assert.equal(endpoint?.apiKey, "saved-key");
  assert.equal(endpoint?.baseUrl, "http://saved-gateway");
  assert.equal(endpoint?.model, "saved-model");
});

test("a turn text exactly at its limit is journaled whole, and a longer one is cut and marked", async (t) => {
  // The cap is inclusive. Past it the text is cut and the journal says so,
  // which is what tells the owner the audit holds less than was typed.
  // 上限是包含边界的。超过时文本被裁，Journal 会说明这一点——所有者由此知道审计里存的
  // 少于输入的内容。
  const directory = await scratch(t);
  const atLimit = "x".repeat(TURN_TEXT_LIMIT);
  const whole = await beginMainAgentTurn({ dataDirectory: directory, text: atLimit, source: "cli", turnId: "turn-at-limit" });
  await finishMainAgentTurn(whole, { status: "completed", reply: "y".repeat(TURN_TEXT_LIMIT) });
  const cut = await beginMainAgentTurn({ dataDirectory: directory, text: `${atLimit}x`, source: "cli", turnId: "turn-over" });
  await finishMainAgentTurn(cut, { status: "completed", reply: `${"y".repeat(TURN_TEXT_LIMIT)}y` });

  const journal = createJournalStore(directory);
  try {
    const events = await journal.list();
    const payloadOf = (type: string, turnId: string): Record<string, unknown> =>
      (events.find((event) => event.type === type && (event.payload as Record<string, unknown>).turnId === turnId)?.payload ?? {}) as Record<string, unknown>;
    const atStart = payloadOf("main_agent.turn_started", "turn-at-limit");
    assert.equal(atStart.input, atLimit);
    assert.equal("inputTruncated" in atStart, false);
    const atEnd = payloadOf("main_agent.turn_completed", "turn-at-limit");
    assert.equal(atEnd.reply, "y".repeat(TURN_TEXT_LIMIT));
    assert.equal("replyTruncated" in atEnd, false);

    const overStart = payloadOf("main_agent.turn_started", "turn-over");
    assert.equal(overStart.input, `${atLimit}\n…[truncated]`);
    assert.equal(overStart.inputTruncated, true);
    const overEnd = payloadOf("main_agent.turn_completed", "turn-over");
    assert.equal(overEnd.reply, `${"y".repeat(TURN_TEXT_LIMIT)}\n…[truncated]`);
    assert.equal(overEnd.replyTruncated, true);
  } finally {
    (journal as { close?: () => void }).close?.();
  }
  // The transcript shows what was typed, up to its own cut, and marks the cut.
  // 转录显示输入的内容，直到它自己的裁剪处，并标出被裁。
  const records = await readMainAgentTurnRecords(directory);
  assert.equal(records.find((record) => record.id === "turn-at-limit")?.text, atLimit);
});

test("a tool input exactly at its limit is summarised whole", async (t) => {
  // The summary is the input as JSON: a text of two characters less than the
  // limit fills it exactly.
  // 摘要是输入的 JSON：比上限少两个字符的文本恰好把它填满。
  const directory = await scratch(t);
  const turn = await beginMainAgentTurn({ dataDirectory: directory, text: "work", source: "cli", turnId: "turn-input" });
  let emit: (event: unknown) => void = () => undefined;
  observeMainAgentSession({ subscribe(callback: (event: unknown) => void) { emit = callback; return undefined; } }, turn);
  const text = "x".repeat(TOOL_INPUT_LIMIT - 2);

  emit({ type: "tool_execution_start", toolCallId: "c1", toolName: "read_file", args: text });

  assert.equal(turn.toolCalls.length, 1);
  assert.equal(turn.toolCalls[0]?.name, "read_file");
  assert.equal(turn.toolCalls[0]?.inputSummary, `"${text}"`);
});

test("the conversation router authenticates with the saved key, and sends no header without one", async (t) => {
  // The routing call goes to the same gateway as the turns. Without the key
  // an authenticated gateway refuses it and every ambiguous follow-up would
  // quietly start a new Main Agent.
  // 路由调用与回合去同一个网关。没有密钥，要求认证的网关会拒绝它，于是每一个有歧义的后续
  // 请求都会悄悄启动一个新的主 Agent。
  const directory = await scratch(t);
  await appendMainAgentTurnRecord(directory, {
    id: "turn-a", text: "整理报告", status: "completed",
    startedAt: "2026-12-01T09:00:00.000Z", completedAt: "2026-12-01T09:00:05.000Z", reply: "已整理。", conversationId: "conversation-a",
  });
  const routeWith = async (apiKey: string | undefined): Promise<{ route: unknown; authorization: string | null }> => {
    let authorization: string | null = null;
    const route = await routeConversation({
      dataDirectory: directory,
      text: "把这个整理成一份简报",
      context: { kind: "conversation", id: "conversation-a" },
      environment: { CLONE_AI_NATIVE_BASE_URL: "http://router", CLONE_AI_NATIVE_MODEL: "router-model", ...(apiKey === undefined ? {} : { CLONE_AI_NATIVE_API_KEY: apiKey }) },
      fetchImpl: (async (_url: string, init: RequestInit) => {
        authorization = new Headers(init.headers).get("authorization");
        return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ continue: true, reason: "same report" }) } }] }), { status: 200 });
      }) as unknown as typeof fetch,
    });
    return { route, authorization };
  };

  const withKey = await routeWith("saved-key");
  assert.equal(withKey.authorization, "Bearer saved-key");
  assert.equal((withKey.route as { source: string }).source, "model");
  const withoutKey = await routeWith(undefined);
  assert.equal(withoutKey.authorization, null);
});

test("a turn claims only the runs its own conversation asked for", async (t) => {
  // Runs that appear while the turn runs are returned as the turn's own, and
  // recorded as what it dispatched. Another conversation's dispatch, a
  // schedule or a worker may all create runs in that window; only the runs
  // whose trigger names this conversation are its work.
  // 回合运行期间出现的 Run 会作为它自己的 Run 返回，并记成它派发的工作。别的对话的派发、
  // 定时任务或 Worker 都可能在这个窗口里创建 Run；只有 Trigger 点名本对话的 Run 才是它的。
  const directory = await scratch(t);
  const dispatch = async (conversationId: string): Promise<void> => {
    const other = await createRuntimeAssembly({ dataDirectory: directory, workspacePath: directory });
    try {
      await other.runtime.acceptTrigger({ kind: "query", summary: "work asked elsewhere", payload: { source: "main-agent", conversationId } });
    } finally {
      other.close();
    }
  };
  let released = false;
  const result = await runNativeMainAgentTurn({
    dataDirectory: directory, text: "start some work", source: "cli", conversationId: "conversation-a",
    endpoint: { baseUrl: "http://gateway", model: "test-model" },
    fetchImpl: (async (_url: string, init: RequestInit) => {
      if (!released) {
        released = true;
        // Released while the model is still answering, as a concurrent dispatch would be.
        // 在模型仍在回答时释放，正如并发的派发一样。
        setImmediate(() => { void dispatch("conversation-a"); void dispatch("conversation-b"); });
        // The answer waits until both runs exist.
        // 等到两个 Run 都存在之后再给出回答。
        for (let step = 0; step < 400 && (await runsIn(directory)).length < 2; step += 1) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      }
      void init;
      return sseResponse([{ choices: [{ delta: { content: "started" } }] }, { choices: [{ delta: {}, finish_reason: "stop" }] }]);
    }) as unknown as typeof fetch,
  });

  assert.equal(result.error, undefined);
  assert.equal(result.newRuns.length, 1, `only the run of this conversation, got: ${result.newRuns.map((run) => run.id).join(", ")}`);
});

test("a question may offer the full four choices", async (t) => {
  // The tool's schema advertises two to four choices. A question with four
  // is the advertised maximum, not one past it.
  // 工具的 schema 宣称两到四个选项。四个问题就是宣称的上限，而不是超出上限。
  const broker = new OwnerQuestionBroker();
  t.after(() => broker.closeAll());

  const answer = broker.ask({ conversationId: "conversation", question: "Which report?", choices: [{ label: "A" }, { label: "B" }, { label: "C" }, { label: "D" }] });
  const pending = broker.list()[0];
  assert.ok(pending);
  assert.deepEqual(pending.choices.map((choice) => choice.label), ["A", "B", "C", "D"]);
  await broker.answer(pending.id, { choiceId: "choice-4" });
  assert.equal((await answer).label, "D");
});

test("the current goal is kept in a shrunk summary even when it is the oldest line dropped", () => {
  // A one-shot task starts with the goal and then runs many tool turns. When
  // the summary must shrink, the newest lines win and the goal would be the
  // first to go; it is pushed back in instead.
  // 一次性的任务以目标开头，然后是许多工具轮次。摘要必须收缩时最新的行优先，目标会最先
  // 被挤掉；这时要把目标重新放回去。
  const call = (id: string): AgentMessage => ({ role: "assistant", content: "working", toolCalls: [{ id, name: "read_file", arguments: "{}" }] });
  const result = (id: string): AgentMessage => ({ role: "tool", toolCallId: id, content: "x".repeat(150) });
  const messages: AgentMessage[] = [
    { role: "system", content: "system" },
    { role: "user", content: "GOAL: migrate the payment module to the new ledger API and keep the tests green" },
    call("c1"), result("c1"), call("c2"), result("c2"),
    { role: "user", content: "NEW: also update the docs" },
  ];

  const outcome = compactTranscript(messages, { estimatedTokens: 100, keepTailTokens: 1, summaryChars: 200 });

  assert.equal(outcome.droppedMessages, 5, "everything before the newest request is dropped");
  assert.ok(outcome.summary.startsWith(COMPACTION_PREAMBLE));
  assert.match(outcome.summary, /GOAL: migrate the payment module/);
});

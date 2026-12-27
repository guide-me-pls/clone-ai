import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runNativeMainAgentTurn } from "../src/main-agent/native-runtime.ts";
import { accountContext } from "../src/main-agent/context-accounting.ts";
import { appendMainAgentTurnRecord } from "../src/main-agent/turn-audit.ts";
import { projectTurnAudits } from "../src/audit/turn-audit.ts";
import { createJournalStore } from "../src/core/sqlite-journal.ts";
import { BOOTSTRAP_CHARS_PER_TOKEN, IMAGE_TOKENS } from "../src/agent/token-estimate.ts";

function sseResponse(content: string): Response {
  return new Response(
    [
      `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}`,
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}`,
      `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 4, total_tokens: 104 } })}`,
      "data: [DONE]",
      "",
    ].join("\n\n"),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

test("context accounting splits the assembled prompt into owner-facing parts", () => {
  const accounting = accountContext({
    systemPrompt: `${"C".repeat(100)}${"I".repeat(50)}${"B".repeat(200)}${"M".repeat(30)}${"S".repeat(40)}${"O".repeat(10)}`,
    charter: "C".repeat(100),
    instructions: "I".repeat(50),
    briefing: "B".repeat(200),
    memory: "M".repeat(30),
    skillsListing: "S".repeat(40),
    history: [
      { role: "user", content: "h".repeat(40) },
      { role: "assistant", content: "a".repeat(60) },
    ],
    userMessage: { role: "user", content: "u".repeat(20) },
    tools: [{
      name: "read_file",
      description: "d".repeat(30),
      parameters: { type: "object", properties: { path: { type: "string" } } },
      run: async () => ({ content: "" }),
    }],
  });
  const byId = new Map(accounting.parts.map((part) => [part.id, part]));
  assert.equal(byId.get("charter")?.characters, 100);
  assert.equal(byId.get("instructions")?.characters, 50);
  assert.equal(byId.get("briefing")?.characters, 200);
  assert.equal(byId.get("memory")?.characters, 30);
  assert.equal(byId.get("skills")?.characters, 40);
  assert.equal(byId.get("system-other")?.characters, 10);
  assert.equal(byId.get("history")?.characters, 100);
  assert.equal(byId.get("user")?.characters, 20);
  assert.ok((byId.get("tools")?.characters ?? 0) > 40);
  assert.equal(accounting.source, "bootstrap");
  const totalChars = accounting.parts.reduce((total, part) => total + part.characters, 0);
  assert.equal(accounting.estimatedTokens, Math.ceil(totalChars / BOOTSTRAP_CHARS_PER_TOKEN));
});

test("an image in the current message carries the loop's image token cost", () => {
  const accounting = accountContext({
    systemPrompt: "system",
    charter: "system",
    history: [],
    userMessage: {
      role: "user",
      content: [
        { type: "text", text: "look" },
        { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
      ],
    },
    tools: [],
  });
  const user = accounting.parts.find((part) => part.id === "user");
  assert.ok(user);
  assert.equal(user.estimatedTokens, Math.ceil(4 / BOOTSTRAP_CHARS_PER_TOKEN) + IMAGE_TOKENS);
});

test("MCP tool schemas are accounted separately from built-in tools", () => {
  const accounting = accountContext({
    systemPrompt: "system",
    charter: "system",
    history: [],
    userMessage: { role: "user", content: "hi" },
    tools: [
      {
        name: "read_file",
        description: "builtin ".repeat(10),
        parameters: { type: "object" },
        run: async () => ({ content: "" }),
      },
      {
        name: "mcp__browser__click",
        description: "mcp ".repeat(20),
        parameters: { type: "object", properties: { selector: { type: "string" } } },
        run: async () => ({ content: "" }),
      },
    ],
  });
  const byId = new Map(accounting.parts.map((part) => [part.id, part]));
  assert.ok((byId.get("tools")?.characters ?? 0) > 0);
  assert.ok((byId.get("mcp-tools")?.characters ?? 0) > 30);
  assert.ok((byId.get("mcp-tools")?.estimatedTokens ?? 0) > 0);
  const totalChars = accounting.parts.reduce((total, part) => total + part.characters, 0);
  assert.equal(accounting.estimatedTokens, Math.ceil(totalChars / BOOTSTRAP_CHARS_PER_TOKEN));
});

test("a native Main Agent turn journals the context ledger without leaking prompt text", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-context-ledger-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const fetchImpl = (async () => sseResponse("OK.")) as unknown as typeof fetch;
  const result = await runNativeMainAgentTurn({
    dataDirectory: directory,
    text: "chart my day",
    source: "cli",
    endpoint: { baseUrl: "http://gateway", model: "m" },
    fetchImpl,
  });
  assert.equal(result.reply, "OK.");

  const journal = createJournalStore(directory);
  try {
    const events = await journal.list();
    const accounted = events.find((event) => event.type === "main_agent.context_accounted");
    assert.ok(accounted);
    const payload = accounted.payload as {
      estimatedTokens: number;
      source: string;
      parts: Array<{ id: string; characters: number; estimatedTokens: number }>;
      window: { effectiveWindow: number; compactAt: number; warnAt: number; blockedAt: number };
      tools: number;
      historyMessages: number;
    };
    assert.ok(payload.estimatedTokens > 0);
    assert.equal(payload.source, "bootstrap");
    const ids = payload.parts.map((part) => part.id);
    assert.ok(ids.includes("charter"));
    assert.ok(ids.includes("user"));
    assert.ok(ids.includes("tools"));
    assert.ok(payload.tools > 0);
    assert.ok(payload.window.compactAt > 0);
    assert.ok(payload.window.blockedAt > payload.window.compactAt);
    // Counts only: neither the charter nor the owner's message text is copied
    // into this event. 只记计数：charter 与所有者消息正文都没有拷进本事件。
    const serialized = JSON.stringify(payload);
    assert.doesNotMatch(serialized, /You are clone-main/);
    assert.doesNotMatch(serialized, /chart my day/);

    const turn = projectTurnAudits(events).find((candidate) => candidate.context !== undefined);
    assert.ok(turn?.context);
    assert.equal(turn.context.estimatedTokens, payload.estimatedTokens);
    assert.deepEqual(turn.context.parts.map((part) => part.id), ids);
  } finally {
    (journal as { close?: () => void }).close?.();
  }
});

test("a compaction records tokens after and tokens saved", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-context-compact-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const long = "x".repeat(1_400);
  // Large enough that the transcript dominates the tool schema, so compaction
  // can actually reduce the transcript instead of keeping the whole tail.
  // 足够大，使对话记录压倒工具 Schema，压缩才能真正缩小记录而不是保留整个尾部。
  for (let index = 0; index < 100; index += 1) {
    await appendMainAgentTurnRecord(directory, {
      id: `turn-${index}`,
      text: `question ${index} ${long}`,
      status: "completed",
      startedAt: new Date(Date.now() - (100 - index) * 60_000).toISOString(),
      completedAt: new Date(Date.now() - (100 - index) * 60_000 + 1_000).toISOString(),
      reply: `answer ${index} ${long}`,
    });
  }
  let body: { messages: Array<{ role: string; content?: string }> } | undefined;
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    body = JSON.parse(String(init.body)) as typeof body;
    return sseResponse("OK.");
  }) as unknown as typeof fetch;
  // 92k window → effective 92k (default maxOutputTokens = 0), compactAt round(92,000 * 0.85) = 78,200;
  // 100 long turns exceed the compact threshold and shrink below it after compaction.
  // 92k 窗口 → 默认不扣输出预留，有效窗口即 92k，compactAt = round(92,000 * 0.85) = 78,200；100 个长回合越过压缩阈值，
  // 压缩后回到阈值之下。
  const result = await runNativeMainAgentTurn({
    dataDirectory: directory,
    text: "newest question",
    source: "cli",
    endpoint: { baseUrl: "http://gateway", model: "m" },
    fetchImpl,
    contextWindow: 92_000,
    historyTurns: 120,
  });
  assert.equal(result.reply, "OK.");
  assert.ok((body?.messages.length ?? 0) < 201);

  const journal = createJournalStore(directory);
  try {
    const events = await journal.list();
    const compaction = events.find((event) => event.type === "main_agent.context_compacted")?.payload as {
      estimatedTokens: number;
      estimatedTokensAfter?: number;
      savedTokens?: number;
    };
    assert.ok(compaction.estimatedTokensAfter !== undefined);
    assert.ok(compaction.estimatedTokensAfter < compaction.estimatedTokens);
    assert.equal(compaction.savedTokens, compaction.estimatedTokens - compaction.estimatedTokensAfter);

    const turn = projectTurnAudits(events).find((candidate) => candidate.context !== undefined);
    assert.equal(turn?.context?.window.compactAt, 78_200);
    assert.equal(turn?.compactions[0]?.estimatedTokensAfter, compaction.estimatedTokensAfter);
    assert.equal(turn?.compactions[0]?.savedTokens, compaction.savedTokens);
  } finally {
    (journal as { close?: () => void }).close?.();
  }
});

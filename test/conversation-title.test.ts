import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  REGENERATE_EVERY_TURNS,
  cleanConversationTitle,
  conversationTitlePrompt,
  conversationTitlesFile,
  generateConversationTitle,
  readConversationTitles,
  scheduleConversationTitle,
  titleSourceTurns,
  writeConversationTitle,
} from "../src/main-agent/conversation-title.ts";
import type { MainAgentTurnRecord } from "../src/main-agent/turn-audit.ts";

function turn(id: string, text: string, reply: string, minute: number): MainAgentTurnRecord {
  return {
    id,
    text,
    status: "completed",
    startedAt: `2026-12-25T10:${String(minute).padStart(2, "0")}:00.000Z`,
    completedAt: `2026-12-25T10:${String(minute).padStart(2, "0")}:30.000Z`,
    reply,
  };
}

test("conversation titles are cleaned to a single short line and reject refusals", () => {
  assert.equal(cleanConversationTitle('标题："排查 Antigravity 登录问题"。'), "排查 Antigravity 登录问题");
  assert.equal(cleanConversationTitle("  **   "), undefined);
  assert.equal(cleanConversationTitle("抱歉，我无法生成标题"), undefined);
  assert.equal(cleanConversationTitle("1. 整理 ToolBox 记忆条目"), "整理 ToolBox 记忆条目");
  const long = cleanConversationTitle("这是一个很长很长的标题用来测试超过二十八个字符时的截断行为是否稳定可靠");
  assert.ok(long !== undefined && Array.from(long).length <= 28);
});

test("title prompts include only completed turns with replies, newest kept", () => {
  const turns = [
    turn("t1", "第一问", "第一答", 1),
    turn("t2", "第二问", "", 2),
    { ...turn("t3", "第三问", "第三答", 3), status: "failed" as const },
    turn("t4", "第四问", "第四答", 4),
  ];
  const source = titleSourceTurns(turns);
  assert.deepEqual(source.map((item) => item.text), ["第一问", "第四问"]);
  const documentTurn = turn("t5", "总结附件\n\n[attached documents: notes.md (11 characters)]", "已总结", 5);
  assert.deepEqual(titleSourceTurns([documentTurn]).map((item) => item.text), ["总结附件"]);
  const prompt = conversationTitlePrompt({ turns: source, currentTitle: "旧标题" });
  assert.match(prompt, /\[1\] 用户：第一问/);
  assert.match(prompt, /当前标题（可保留或改写）：旧标题/);
  assert.match(prompt, /只输出标题本身/);
});

test("generated titles are stored atomically and read back by conversation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "clone-title-store-"));
  try {
    await writeConversationTitle(directory, "conversation-a", {
      title: "排查登录问题",
      updatedAt: "2026-12-25T10:00:00.000Z",
      upToTurnCount: 1,
      model: "test-model",
    });
    await writeConversationTitle(directory, "main-agent-conversation", {
      title: "跟进 Antigravity 升级",
      updatedAt: "2026-12-25T10:05:00.000Z",
      upToTurnCount: 3,
    });
    const titles = await readConversationTitles(directory);
    assert.equal(titles["conversation-a"]?.title, "排查登录问题");
    assert.equal(titles["main-agent-conversation"]?.title, "跟进 Antigravity 升级");
    const raw = JSON.parse(await readFile(conversationTitlesFile(directory), "utf8")) as { version: number };
    assert.equal(raw.version, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("generateConversationTitle uses the model answer, and skips when unusable", async () => {
  const directory = await mkdtemp(join(tmpdir(), "clone-title-gen-"));
  try {
    const turns = [turn("t1", "查一下 Antigravity 登录", "日志显示 token 写入失败", 1)];
    let seenPrompt = "";
    const record = await generateConversationTitle({
      dataDirectory: directory,
      conversationId: "conversation-x",
      turns,
      complete: async (prompt) => {
        seenPrompt = prompt;
        return "排查 Antigravity 登录失败\n多余的第二行";
      },
    });
    assert.ok(record !== undefined);
    assert.equal(record.title, "排查 Antigravity 登录失败");
    assert.equal(record.upToTurnCount, 1);
    assert.match(seenPrompt, /查一下 Antigravity 登录/);
    const refused = await generateConversationTitle({
      dataDirectory: directory,
      conversationId: "conversation-x",
      turns,
      complete: async () => "抱歉，我无法总结。",
    });
    assert.equal(refused, undefined);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("scheduleConversationTitle writes a title once, then waits for more turns", async () => {
  const directory = await mkdtemp(join(tmpdir(), "clone-title-schedule-"));
  try {
    const turns = [turn("t1", "整理记忆条目", "已列出冲突", 1)];
    let calls = 0;
    const { setConversationTitleCompleterForTest } = await import("../src/main-agent/conversation-title.ts");
    setConversationTitleCompleterForTest(async () => {
      calls += 1;
      return "整理记忆冲突";
    });
    const stored = (await readConversationTitles(directory))["conversation-y"];
    scheduleConversationTitle({ dataDirectory: directory, conversationId: "conversation-y", turns, ...(stored === undefined ? {} : { stored }) });
    for (let index = 0; index < 60 && calls === 0; index += 1) await new Promise((resolve) => setTimeout(resolve, 15));
    for (let index = 0; index < 60; index += 1) {
      if ((await readConversationTitles(directory))["conversation-y"] !== undefined) break;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assert.equal(calls, 1);
    assert.equal((await readConversationTitles(directory))["conversation-y"]?.title, "整理记忆冲突");
    const updated = (await readConversationTitles(directory))["conversation-y"];
    const extra = [...turns, turn("t2", "继续", "好的", 2), turn("t3", "再看", "好的", 3), turn("t4", "还有", "好的", 4)];
    scheduleConversationTitle({ dataDirectory: directory, conversationId: "conversation-y", turns: extra, ...(updated === undefined ? {} : { stored: updated }) });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(calls, 1, `must not regenerate before ${REGENERATE_EVERY_TURNS} additional completed turns`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

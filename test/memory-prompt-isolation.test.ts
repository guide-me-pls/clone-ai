/**
 * Prompt-isolation tests: a failing situation briefing must not silence memory
 * push or executor descriptions, and a failing memory push must not silence the
 * briefing, while the charter carries the memory Q&A policy for version 33.
 * 简报隔离测试：情境简报失败不能连带屏蔽推记忆与执行者描述，推记忆失败也不能连带屏蔽简报；
 * 同时 Charter 第 32 版包含面向记忆问答的策略提示。
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { assembleMainAgentSystemPrompt, compileMainAgentPrompt, MAIN_AGENT_CHARTER, MAIN_AGENT_CHARTER_VERSION } from "../src/main-agent/prompt.ts";
import { pinEnv } from "./helpers/pinned-env.ts";

async function tempDir(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "clone-memory-prompt-iso-"));
  t.after(async () => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return directory;
}

test("charter version 33 states the focused keyword recall and tool-use policy", () => {
  assert.equal(MAIN_AGENT_CHARTER_VERSION, 33);
  assert.match(MAIN_AGENT_CHARTER, /云舟 \(Cloudark\), the orchestrator of Clone AI/);
  assert.doesNotMatch(MAIN_AGENT_CHARTER, /Main Agent of Clone AI/);
  assert.match(MAIN_AGENT_CHARTER, /call recall_memory with focused keywords \(who or what, not the whole question\)/);
  assert.match(MAIN_AGENT_CHARTER, /Never say you will check memory without actually calling a tool in this turn/);
});

test("corrupting memory-index.db fails memory push but keeps briefing and executors intact", async (t) => {
  const dataDirectory = await tempDir(t);
  pinEnv(t, { CLONE_AI_JOURNAL: "jsonl" });
  // Seed a valid journal with a personal-state fact for the briefing, then
  // break the memory index SQLite file so pushRelevantMemories throws.
  // 先写入含个人状态事实的有效 Journal 供简报读取，再破坏记忆索引库使推记忆抛出异常。
  const { createJournalStore } = await import("../src/core/sqlite-journal.ts");
  const { PersonalStateStore } = await import("../src/state/personal-state-store.ts");
  const seeded = createJournalStore(dataDirectory);
  try {
    await new PersonalStateStore(seeded).recordCommitment({
      title: "Submit the quarterly risk report",
      kind: "deadline",
      dueAt: "2026-12-31T00:00:00.000Z",
      provenance: { authoredBy: "owner", proposedBy: "clone-main" },
    });
  } finally {
    (seeded as { close?: () => void }).close?.();
  }
  await writeFile(join(dataDirectory, "memory-index.db"), "not a sqlite database at all".repeat(20), "utf8");

  const compiled = await compileMainAgentPrompt({
    dataDirectory,
    query: "What commitments are due?",
    environment: { ...process.env, CLONE_AI_JOURNAL: "jsonl" },
  });

  assert.equal(compiled.briefingError, undefined);
  assert.ok(compiled.briefing !== undefined && compiled.briefing.length > 0, "briefing must survive a push failure");
  assert.ok(compiled.systemPrompt.includes(compiled.briefing));
  assert.doesNotMatch(compiled.systemPrompt, /Situation briefing unavailable/);
  assert.match(compiled.systemPrompt, /Memory push unavailable for this turn: .*use recall_memory if needed/);
  assert.match(compiled.systemPrompt, /Valid agentId values and the capabilities/);
  assert.equal(compiled.memoryContext, undefined);
});

test("prompt assembly keeps each independent section when another fails", () => {
  const base = { machine: "MACHINE-GUIDANCE", conversation: "CONVERSATION-GUIDANCE" };
  // Briefing failed, push and executors succeeded:
  // 简报失败，但推记忆与执行者列表成功：
  const pushSurvives = assembleMainAgentSystemPrompt({
    ...base,
    briefingText: "Situation briefing unavailable: synthetic connector failure",
    memoryContextText: "- Owner prefers blue reports [id: mem-1]",
    executorsText: "Valid agentId values: worker",
  });
  assert.match(pushSurvives, /Situation briefing unavailable: synthetic connector failure/);
  assert.match(pushSurvives, /- Owner prefers blue reports \[id: mem-1\]/);
  assert.match(pushSurvives, /Valid agentId values: worker/);

  // Push failed, briefing and executors succeeded:
  // 推记忆失败，但简报与执行者列表成功：
  const briefingSurvives = assembleMainAgentSystemPrompt({
    ...base,
    briefingText: "Current situation: one overdue commitment.",
    pushError: "Memory push unavailable for this turn: db error (use recall_memory if needed)",
    executorsText: "Valid agentId values: worker",
  });
  assert.match(briefingSurvives, /Current situation: one overdue commitment\./);
  assert.doesNotMatch(briefingSurvives, /Situation briefing unavailable/);
  assert.match(briefingSurvives, /Memory push unavailable for this turn: db error \(use recall_memory if needed\)/);
  assert.match(briefingSurvives, /Valid agentId values: worker/);
});

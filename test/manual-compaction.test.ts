/**
 * Manual conversation compaction: the checkpoint the Context popover's
 * "压缩会话" button writes and the history the next turn rebuilds from it.
 * 手动压缩对话：上下文弹层「压缩会话」按钮写入的检查点，以及下一回合据此重建的历史。
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { startCompanionServer } from "../src/companion-server.ts";
import { runNativeMainAgentTurn } from "../src/main-agent/native-runtime.ts";
import {
  compactMainAgentConversation,
  MANUAL_COMPACTION_FILE,
  readManualCompaction,
} from "../src/main-agent/manual-compaction.ts";
import { appendMainAgentTurnRecord } from "../src/main-agent/turn-audit.ts";
import { COMPACTION_PREAMBLE } from "../src/main-agent/context-window.ts";
import { companionFetch } from "./helpers/companion-api.ts";

const CONVERSATION = "conversation-compact-test";

async function seedTurns(directory: string): Promise<void> {
  for (let index = 0; index < 4; index += 1) {
    const at = new Date(Date.now() - (4 - index) * 60_000).toISOString();
    const marker = `MARKER-${index}-${"z".repeat(400)}`;
    await appendMainAgentTurnRecord(directory, {
      id: `compact-turn-${index}`,
      text: `question-${index} ${marker}`,
      status: "completed",
      startedAt: at,
      completedAt: at,
      reply: `answer-${index} ${marker}`,
      conversationId: CONVERSATION,
    });
  }
}

function sseAnswer(): Response {
  return new Response(
    [
      `data: ${JSON.stringify({ choices: [{ delta: { content: "OK." } }] })}`,
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}`,
      `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 4, total_tokens: 104 } })}`,
      "data: [DONE]",
      "",
    ].join("\n\n"),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

test("manual compaction summarises older turns and persists a checkpoint", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-manual-compact-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await seedTurns(directory);

  const outcome = await compactMainAgentConversation(directory, CONVERSATION);
  assert.equal(outcome.ok, true, outcome.ok ? "" : outcome.error);
  if (!outcome.ok) return;
  assert.ok(outcome.result.droppedTurns >= 1);
  assert.ok(outcome.result.keptTurns >= 1);
  assert.ok(outcome.result.afterTokens < outcome.result.beforeTokens);
  const checkpoint = await readManualCompaction(directory, CONVERSATION);
  assert.ok(checkpoint);
  assert.equal(checkpoint.droppedTurns, outcome.result.droppedTurns);
  assert.ok(checkpoint.summary.includes(COMPACTION_PREAMBLE));
  assert.match(checkpoint.summary, /question-0/);
  assert.doesNotMatch(checkpoint.summary, /question-3/);
  const raw = JSON.parse(await readFile(join(directory, MANUAL_COMPACTION_FILE), "utf8")) as Record<string, unknown>;
  assert.ok(CONVERSATION in raw);
});

test("a later turn rebuilds history from the summary and the kept tail", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-manual-compact-history-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await seedTurns(directory);
  const outcome = await compactMainAgentConversation(directory, CONVERSATION);
  assert.equal(outcome.ok, true);

  let body: { messages: Array<{ role: string; content?: unknown }> } | undefined;
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    body = JSON.parse(String(init.body)) as typeof body;
    return sseAnswer();
  }) as unknown as typeof fetch;
  const result = await runNativeMainAgentTurn({
    dataDirectory: directory,
    text: "newest question",
    source: "cli",
    conversationId: CONVERSATION,
    endpoint: { baseUrl: "http://gateway", model: "m" },
    fetchImpl,
  });
  assert.equal(result.reply, "OK.");
  assert.ok(body);
  const serialized = JSON.stringify(body.messages);
  assert.ok(serialized.includes("Earlier conversation (compacted deterministically"), "summary message must be prepended");
  assert.ok(serialized.includes("question-0"), "the summary keeps an excerpt of the dropped turn");
  assert.equal(serialized.includes(`MARKER-0-${"z".repeat(400)}`), false, "the dropped turn's full text must not be resent as history");
  assert.equal(serialized.includes(`MARKER-3-${"z".repeat(400)}`), true, "the newest kept turn stays verbatim");
  assert.match(serialized, /newest question/);
});

test("POST /api/context/compact persists a checkpoint and reports savings", async (t) => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "clone-manual-compact-api-"));
  const workspacePath = await mkdtemp(join(tmpdir(), "clone-manual-compact-ws-"));
  const server = await startCompanionServer({ port: 0, dataDirectory, workspacePath });
  t.after(async () => {
    await server.close();
    await rm(dataDirectory, { recursive: true, force: true });
    await rm(workspacePath, { recursive: true, force: true });
  });
  await seedTurns(dataDirectory);

  const response = await companionFetch(server.url, server.token, "/api/context/compact", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ conversationId: CONVERSATION }),
  });
  assert.equal(response.status, 200);
  const body = await response.json() as {
    ok: boolean;
    droppedTurns: number;
    keptTurns: number;
    savedTokens: number;
    beforeTokens: number;
    afterTokens: number;
  };
  assert.equal(body.ok, true);
  assert.ok(body.droppedTurns >= 1);
  assert.ok(body.savedTokens > 0);
  assert.ok(body.afterTokens < body.beforeTokens);
  assert.ok(await readManualCompaction(dataDirectory, CONVERSATION));

  const empty = await companionFetch(server.url, server.token, "/api/context/compact", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ conversationId: "conversation-nothing-here" }),
  });
  assert.equal(empty.status, 400);
  const invalid = await companionFetch(server.url, server.token, "/api/context/compact", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ conversationId: "../escape" }),
  });
  assert.equal(invalid.status, 400);
});

test("manual compaction stays inside the 24-turn window and never grows the next request", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-manual-compact-window-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (let index = 0; index < 60; index += 1) {
    const at = new Date(Date.now() - (60 - index) * 60_000).toISOString();
    await appendMainAgentTurnRecord(directory, {
      id: `window-turn-${index}`,
      text: `question-${index} ${"u".repeat(120)}`,
      status: "completed",
      startedAt: at,
      completedAt: at,
      reply: `answer-${index} ${"a".repeat(120)}`,
      conversationId: CONVERSATION,
    });
  }
  const capture = async (): Promise<{ messages: Array<{ role: string; content?: unknown }>; chars: number }> => {
    let body: { messages: Array<{ role: string; content?: unknown }> } | undefined;
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      body = JSON.parse(String(init.body)) as typeof body;
      return sseAnswer();
    }) as unknown as typeof fetch;
    await runNativeMainAgentTurn({
      dataDirectory: directory,
      text: "window probe",
      source: "cli",
      conversationId: CONVERSATION,
      endpoint: { baseUrl: "http://gateway", model: "m" },
      fetchImpl,
    });
    assert.ok(body);
    return { messages: body.messages, chars: JSON.stringify(body.messages).length };
  };
  const before = await capture();
  assert.ok(before.messages.length <= 51, `baseline history should be bounded by the 24-turn window: ${before.messages.length} messages`);
  const outcome = await compactMainAgentConversation(directory, CONVERSATION);
  assert.equal(outcome.ok, true, outcome.ok ? "" : outcome.error);
  if (!outcome.ok) return;
  assert.ok(outcome.result.droppedTurns >= 1);
  assert.ok(outcome.result.keptTurns < 24, `kept turns must stay below the 24-turn window, got ${outcome.result.keptTurns}`);
  assert.ok(outcome.result.afterTokens < outcome.result.beforeTokens);
  const after = await capture();
  assert.ok(after.messages.length < before.messages.length, `compacted history must have fewer messages: ${after.messages.length} vs ${before.messages.length}`);
  assert.ok(after.chars < before.chars, `compacted history must be smaller in characters: ${after.chars} vs ${before.chars}`);
});

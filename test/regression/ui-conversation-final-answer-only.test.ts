/**
 * Conversation view shows requests, final answers and final outcomes only.
 * Tool activity, task updates and verification detail stay in audit/task views.
 * 对话视图只显示请求、最终回答与最终成果；工具活动、任务更新与核验明细留在审计/任务视图。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";

const ui = join(process.cwd(), "apps", "desktop", "ui");
const read = (name: string): Promise<string> => readFile(join(ui, name), "utf8");

function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>'"]/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "'": "&#39;",
    '"': "&quot;",
  }[character] ?? character));
}

function loadTurnLog(app: string) {
  const start = app.indexOf("const LOG_STATUS = {");
  const end = app.indexOf("function displayAgentTitle", start);
  assert.ok(start >= 0 && end > start, "turnLogMarkup must exist");
  return runInNewContext(`${app.slice(start, end)}; turnLogMarkup`, {
    escape: escapeHtml,
    richText: (value: unknown) => String(value ?? ""),
    plainPreview: (value: unknown) => String(value ?? ""),
    time: () => "17:13",
  }) as (session: unknown) => string;
}

test("conversation turns omit task updates while keeping the final answer and audit entry", async () => {
  const turnLogMarkup = loadTurnLog(await read("app.js"));
  const html = turnLogMarkup({
    id: "chat",
    kind: "conversation",
    messages: [
      { id: "work-1", role: "clone", text: "任务「整理资料」已完成。", occurredAt: "2026-11-18T09:00:00.000Z", workStatus: "completed" },
      { id: "run-result-1", role: "clone", text: "任务结果：内部执行细节", occurredAt: "2026-11-18T09:01:00.000Z" },
    ],
    turns: [{
      id: "turn-1",
      kind: "turn",
      input: "整理资料",
      status: "completed",
      startedAt: "2026-11-18T08:59:00.000Z",
      journaled: true,
      reply: "已整理，这是最终回答。",
    }],
  });
  assert.match(html, /已整理，这是最终回答。/);
  assert.match(html, /data-open-turn-audit="turn-1"/);
  assert.doesNotMatch(html, /任务更新|data-log-kind="work"|任务「整理资料」已完成。|内部执行细节/);
});

test("conversation tail keeps final outcomes only while task records keep process detail", async () => {
  const app = await read("app.js");
  const start = app.indexOf("function conversationTailMarkup");
  const end = app.indexOf("function renderSession", start);
  assert.ok(start >= 0 && end > start, "conversationTailMarkup must exist");
  const conversationTailMarkup = runInNewContext(`${app.slice(start, end)}; conversationTailMarkup`, {
    outcomeCards: () => '<section class="outcome-cards">最终成果</section>',
    recalledMemoryMarkup: () => '<details data-disclosure="memory">Memory</details>',
    planMarkup: () => '<details data-disclosure="plan">执行计划</details>',
    agentsMarkup: () => '<details data-disclosure="agents">任务详情</details>',
    evidenceMarkup: () => '<details data-disclosure="evidence">证据与产物</details>',
    verificationMarkup: () => '<section data-verification>核验结果</section>',
    traceMarkup: () => '<details data-disclosure="trace">本地执行轨迹</details>',
  }) as (session: unknown, conversation: boolean) => string;

  const conversation = conversationTailMarkup({ id: "chat" }, true);
  assert.match(conversation, /class="outcome-cards"/);
  assert.doesNotMatch(conversation, /data-disclosure="memory"|data-disclosure="plan"|data-disclosure="agents"|data-disclosure="evidence"|data-verification|data-disclosure="trace"|执行计划|任务详情|证据与产物|核验结果|本地执行轨迹|>Memory</);

  const task = conversationTailMarkup({ id: "run-1" }, false);
  for (const marker of ["Memory", "执行计划", "任务详情", "证据与产物", "核验结果", "本地执行轨迹"]) {
    assert.match(task, new RegExp(marker), `task record must keep ${marker}`);
  }
});

test("renderSession delegates the tail and work-only conversations count as empty", async () => {
  const app = await read("app.js");
  const render = app.slice(app.indexOf("function renderSession(session)"), app.indexOf("async function selectSession"));
  assert.match(render, /conversationTailMarkup\(session, conversation\)/);
  assert.doesNotMatch(render, /recalledMemoryMarkup\(session\)|planMarkup\(session\)|agentsMarkup\(session\)|evidenceMarkup\(session\)|verificationMarkup\(session\)|traceMarkup\(session\)/);

  const start = app.indexOf("function sessionHasContent");
  const end = app.indexOf("function displayAgentTitle", start);
  assert.ok(start >= 0 && end > start, "sessionHasContent must exist");
  const sessionHasContent = runInNewContext(`${app.slice(start, end)}; sessionHasContent`, {}) as (session: unknown) => boolean;
  assert.equal(sessionHasContent({ kind: "conversation", turns: [], messages: [{ id: "work-1" }] }), false);
  assert.equal(sessionHasContent({ kind: "conversation", turns: [{ id: "turn-1" }], messages: [] }), true);
  assert.equal(sessionHasContent({ kind: "run", messages: [{ id: "message-1" }] }), true);
});

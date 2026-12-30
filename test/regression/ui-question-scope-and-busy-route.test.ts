/**
 * A pending owner question stays with its conversation: the new-request
 * welcome screen is clean, foreign questions are attributed, and routing never
 * continues a conversation that still has an active turn.
 * 待回答的所有者问题留在其所属对话：新请求欢迎页保持干净，其他对话的问题标明来源，
 * 且路由绝不沿用仍有活动回合的对话。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";

const read = (path: string) => readFile(join(process.cwd(), path), "utf8");

function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function slice(source: string, startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `${startMarker} must exist in app.js`);
  const end = source.indexOf(endMarker, start);
  assert.ok(end > start, `${endMarker} must follow ${startMarker} in app.js`);
  return source.slice(start, end);
}

test("the new-request welcome screen does not dock another task's pending question", async () => {
  const app = await read("apps/desktop/ui/app.js");
  const questionMarkup = runInNewContext(
    `${slice(app, "function questionMarkup(", "/**\n * Pending decisions that belong to other task records")}; questionMarkup`,
    {
      state: {
        dashboard: {
          questions: [{
            id: "question-old",
            conversationId: "conversation-old",
            question: "旧任务在等你选择",
            allowOther: false,
            choices: [{ id: "choice-1", label: "继续" }, { id: "choice-2", label: "停止" }],
          }],
        },
      },
      escape: escapeHtml,
    },
  ) as (session: unknown) => string;

  assert.equal(questionMarkup(null), "", "welcome must not show the previous task's question");
  assert.equal(questionMarkup(undefined), "", "a missing session has no docked question");
  const oldConversation = questionMarkup({ id: "conversation-old", kind: "conversation" });
  assert.match(oldConversation, /回答后继续/);
  assert.match(oldConversation, /data-answer-question="question-old"/);
  assert.doesNotMatch(oldConversation, /来自其他任务/);
  const otherConversation = questionMarkup({ id: "conversation-new", kind: "conversation" });
  assert.match(otherConversation, /来自其他任务/);
  assert.match(otherConversation, /data-open-conversation="conversation-old"/);
  assert.match(otherConversation, /data-answer-question="question-old"/);

  const decisionDock = runInNewContext(
    `${slice(app, "function decisionDock(session)", "function renderDecisionDock")}; decisionDock`,
    {
      questionMarkup: () => "<section class=\"question-card\"></section>",
      approvalMarkup: () => "",
      globalApprovalMarkup: () => "",
      reviewMarkup: () => "",
      globalReviewMarkup: () => "",
    },
  ) as (session: unknown) => string;
  assert.equal(decisionDock(null), "", "the welcome surface has no decision dock");
  assert.match(decisionDock({ id: "conversation-new", kind: "conversation" }), /decision-dock/);
});

test("the sidebar marks the conversation that owns a pending question", async () => {
  const [app, locale] = await Promise.all([
    read("apps/desktop/ui/app.js"),
    read("src/desktop/ui-locale.ts"),
  ]);
  assert.match(app, /session-flag-question/);
  assert.match(app, /pendingQuestion/);
  assert.match(locale, /"session-flag-question":\s*"待回答"/);
  assert.match(locale, /"session-flag-question":\s*"Needs answer"/);
});

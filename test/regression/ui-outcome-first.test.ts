/**
 * The conversation shows whether the task finished, not the internal work
 * orders behind it. 对话显示任务是否完成，而不是背后的内部工作单。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";

import { describeFailureForOwner } from "../../src/core/failure-display.ts";

const ui = join(process.cwd(), "apps", "desktop", "ui");
const readApp = (): Promise<string> => readFile(join(ui, "app.js"), "utf8");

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

function loadAgentsMarkup(app: string) {
  const start = app.indexOf("function displayAgentTitle");
  const end = app.indexOf("function approvalMarkup", start);
  assert.ok(start >= 0 && end > start, "agentsMarkup must exist");
  return runInNewContext(`${app.slice(start, end)}; agentsMarkup`, {
    escape: escapeHtml,
    icon: () => "",
    disclosureOpen: () => false,
    statusMeta: (status: string) => ({ label: status, dot: status }),
    providerLabel: (id: string) => id,
    state: { agentFocus: null, openDisclosures: new Map() },
    outcomeCards: (session: { deliverables?: Array<{ id: string }> }) => (session.deliverables?.length
      ? `<section class="outcome-cards" aria-label="最终成果"><article class="outcome-result" data-outcome-id="${session.deliverables[0]!.id}"></article></section>`
      : ""),
    t: (key: string) => (({
      "outcome-heading": "最终成果",
      "outcome-count": "{count} 项",
      "outcome-untitled": "未命名成果",
      "outcome-kind-document": "文档",
      "outcome-hint-document": "点击查看文档效果",
      "outcome-action-default": "查看最终效果",
    } as Record<string, string>)[key] ?? key),
  }) as (session: unknown) => string;
}

test("cancelled work is a pause the owner can continue, not an error card", async () => {
  const display = describeFailureForOwner("The turn was cancelled.");
  assert.equal(display.cancelled, true);
  assert.match(display.summary, /先停/);
  assert.match(display.guidance, /继续/);
  assert.doesNotMatch(`${display.summary}${display.guidance}`, /错误|Worker|轨迹|下一步/);

  const markup = loadTurnLog(await readApp());
  const paused = markup({
    id: "chat",
    kind: "conversation",
    messages: [],
    turns: [{
      id: "turn-cancelled",
      kind: "turn",
      input: "修复标题过长的问题",
      status: "interrupted",
      startedAt: "2026-12-28T01:59:00.000Z",
      journaled: true,
      compactions: [],
      toolCalls: [],
      spawnedRuns: [],
      priorTurns: 0,
      priorTurnsOmitted: 0,
      error: "The turn was cancelled.",
      errorSummary: "Worker 执行失败。",
      errorGuidance: "查看下方“本地执行轨迹”中的原始错误和最后一次动作。",
    }],
  });
  assert.match(paused, /已暂停/);
  assert.match(paused, /直接说“继续”/);
  assert.doesNotMatch(paused, /log-error|原始错误|The turn was cancelled|Worker 执行失败|下一步|本地执行轨迹/);
  assert.match(paused, /data-open-turn-audit="turn-cancelled"/);
});

test("completed internal work stays out of the conversation while final results remain", async () => {
  const markup = loadAgentsMarkup(await readApp());
  const completed = markup({
    id: "conversation-1",
    status: "completed",
    deliverables: [{
      id: "doc-1",
      kind: "document",
      path: "reports/final.docx",
      title: "修复标题过长的问题",
      exists: true,
    }],
    subagents: [{
      id: "agent-1",
      runId: "run-1",
      agentId: "worker",
      providerId: "native",
      title: "完成本地交付",
      status: "completed",
      summary: "## 实际改动\n\n执行了单元测试和构建检查，详见 /Users/qihoo/study/clone-ai。",
      evidence: [{ kind: "artifact", summary: "wrote app.js", locator: "apps/desktop/ui/app.js" }],
    }],
  });
  assert.match(completed, /class="outcome-cards"/);
  assert.match(completed, /最终成果/);
  assert.match(completed, /data-outcome-id="doc-1"/);
  assert.doesNotMatch(completed, /Agent 协作|完成本地交付|已提交可验证证据|native|实际改动|单元测试|apps\/desktop\/ui\/app\.js/);

  const failed = markup({
    id: "conversation-1",
    status: "failed",
    subagents: [{
      id: "agent-1",
      runId: "run-1",
      agentId: "worker",
      providerId: "native",
      title: "完成本地交付",
      status: "failed",
      summary: "Subagent draft did not satisfy its artifact contract.",
      evidence: [{ kind: "observation", summary: "read_file read README.md", locator: "README.md" }],
    }],
  });
  assert.match(failed, /需要处理/);
  assert.match(failed, /data-open-agent-run="run-1"/);
  assert.doesNotMatch(failed, /Agent 协作|完成本地交付|artifact contract|read_file read README\.md/);
});

test("an explicitly focused completed task can still be opened from the audit", async () => {
  const app = await readApp();
  const start = app.indexOf("function displayAgentTitle");
  const end = app.indexOf("function approvalMarkup", start);
  assert.ok(start >= 0 && end > start, "agentsMarkup must exist");
  const focused = runInNewContext(`${app.slice(start, end)}; agentsMarkup(sessionParam)`, {
    escape: escapeHtml,
    icon: () => "",
    disclosureOpen: () => false,
    statusMeta: (status: string) => ({ label: status, dot: status }),
    providerLabel: (id: string) => id,
    state: {
      agentFocus: { runId: "run-1", agentId: "agent-1" },
      openDisclosures: new Map(),
    },
    outcomeCards: () => "",
    t: (key: string) => key,
    sessionParam: {
      id: "run-1",
      status: "completed",
      subagents: [{
        id: "agent-1",
        runId: "run-2",
        agentId: "worker",
        providerId: "native",
        title: "完成本地交付",
        status: "completed",
        summary: "raw detail",
        evidence: [],
      }],
    },
  }) as string;
  assert.match(focused, /data-agent-focus="true"/);
  assert.match(focused, /data-open-agent-run="run-2"/);
  assert.doesNotMatch(focused, /完成本地交付|raw detail|已提交可验证证据/);
});

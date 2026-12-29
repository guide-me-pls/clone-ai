/**
 * A running turn shows only elapsed progress in the conversation. Tool names,
 * counts and arguments stay in the audit view.
 * 运行中回合在对话里只显示已运行时间；工具名、次数与参数留在审计视图。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";

const ui = join(process.cwd(), "apps", "desktop", "ui");
const readUi = (name: string): Promise<string> => readFile(join(ui, name), "utf8");

function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>'"]/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "'": "&#39;",
    '"': "&quot;",
  }[character] ?? character));
}

async function loadLiveRenderer() {
  const app = await readUi("app.js");
  const liveStart = app.indexOf("function logElapsed");
  const liveEnd = app.indexOf("function logResultMarkup", liveStart);
  assert.ok(liveStart >= 0 && liveEnd > liveStart, "logLiveMarkup must exist");
  return runInNewContext(
    `${app.slice(liveStart, liveEnd)}; ({ logLiveMarkup })`,
    { escape: escapeHtml },
  ) as { logLiveMarkup: (entry: unknown) => string };
}

const startedAt = new Date(Date.now() - 65_000).toISOString();

test("a running turn never renders tool names, counts or arguments", async () => {
  const { logLiveMarkup } = await loadLiveRenderer();
  const markup = logLiveMarkup({
    startedAt,
    toolCalls: [{
      name: "dispatch_task",
      inputSummary: JSON.stringify({
        acceptanceCriteria: ["列出实际文件清单", "给出能否提交的判断"],
        objective: "对 doc_translate 的 ToolBox 改动做只读审查",
        responsibility: "read",
        workBrief: "只允许在独立工作区内写文件",
      }),
      isError: false,
      durationMs: 20,
    }],
  });
  assert.match(markup, /正在执行/);
  assert.match(markup, /已运行 1 分 5 秒/);
  assert.doesNotMatch(markup, /dispatch_task|acceptanceCriteria|objective|workBrief|responsibility/);
  assert.doesNotMatch(markup, /次工具调用|工具调用|\{|\}/);
  assert.doesNotMatch(markup, /doc_translate|列出实际文件清单/);
});

test("an owner question tool does not leak its JSON into the live status", async () => {
  const { logLiveMarkup } = await loadLiveRenderer();
  const markup = logLiveMarkup({
    startedAt,
    toolCalls: [{
      name: "ask_owner",
      inputSummary: JSON.stringify({
        allowOther: true,
        choices: [{ label: "账号密码", description: "在输入框里填写" }],
        question: "需要登录哪个环境？",
      }),
      isError: false,
    }],
  });
  assert.match(markup, /正在执行/);
  assert.match(markup, /已运行 1 分 5 秒/);
  assert.doesNotMatch(markup, /ask_owner|allowOther|choices|question|登录哪个环境|\{|\}/);
});

test("known, unknown and malformed tool inputs all stay out of the live status", async () => {
  const { logLiveMarkup } = await loadLiveRenderer();
  for (const call of [
    { name: "read_file", inputSummary: '{"path":"/tmp/a.ts"}', isError: false },
    { name: "run_command", inputSummary: '{"command":"npm test"}', isError: false },
    { name: "mystery_tool", inputSummary: '{"secret":"do-not-show","nested":{"x":1}}', isError: false },
    { name: "read_file", inputSummary: "not-json-secret", isError: false },
  ]) {
    const markup = logLiveMarkup({ startedAt, toolCalls: [call] });
    assert.match(markup, /正在执行/);
    assert.doesNotMatch(markup, /read_file|run_command|mystery_tool|npm test|do-not-show|not-json-secret/);
    assert.doesNotMatch(markup, /次工具调用|\{|\}/);
  }
});

test("the live card does not mount a tool timeline", async () => {
  const app = await readUi("app.js");
  assert.doesNotMatch(app, /<details class="tool-timeline" data-tool-timeline/);
  assert.doesNotMatch(app, /data-tool-timeline-list/);
  assert.doesNotMatch(app, /data-tool-timeline-count/);
  assert.doesNotMatch(app, /data-tool-timeline-activity/);
  assert.doesNotMatch(app, /data-tool-timeline-live/);
  assert.doesNotMatch(app, /function toolTimelineSummary/);
  assert.doesNotMatch(app, /function liveActivityText/);
});

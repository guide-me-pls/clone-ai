/**
 * The live tool timeline stays a compact disclosure and keeps failures visible in the summary.
 * 实时工具时间线保持紧凑折叠，并在摘要中持续暴露失败。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";

const read = (path: string) => readFile(join(process.cwd(), path), "utf8");

test("the live timeline is a closed native disclosure whose rows are bounded and scrollable", async () => {
  const [app, css] = await Promise.all([
    read("apps/desktop/ui/app.js"),
    read("apps/desktop/ui/redesign.css"),
  ]);
  assert.match(app, /<details class="tool-timeline" data-tool-timeline hidden>/);
  assert.doesNotMatch(app, /<details class="tool-timeline"[^>]*\bopen\b/);
  assert.match(app, /<summary class="tool-timeline-summary">/);
  assert.match(app, /data-tool-timeline-list/);
  assert.match(app, /data-tool-timeline-count/);
  assert.match(app, /data-tool-timeline-activity/);
  assert.match(app, /data-tool-timeline-live/);
  assert.match(app, /timelineList\.appendChild\(node\)/);
  assert.doesNotMatch(app, /timeline\.appendChild\(node\)/);
  assert.doesNotMatch(app, /<div class="tool-timeline" data-tool-timeline/);
  assert.match(css, /\.tool-timeline-summary::-webkit-details-marker\s*\{\s*display:\s*none/);
  assert.match(css, /\.tool-timeline-list\s*\{[^}]*max-height:\s*220px[^}]*overflow-y:\s*auto/s);
  assert.match(css, /\.tool-timeline\[open\]\s*>\s*\.tool-timeline-summary::after/);
});

test("the timeline summary surfaces the active tool and failure/refusal totals", async () => {
  const app = await read("apps/desktop/ui/app.js");
  const start = app.indexOf("function toolTimelineRowState");
  const end = app.indexOf("/**\n * A running turn", start);
  assert.ok(start >= 0 && end > start, "timeline summary helpers must exist");
  const translations: Record<string, string> = {
    "tool-timeline-count": "{count} 次",
    "tool-timeline-failed": "{count} 个失败",
    "tool-timeline-denied": "{count} 个被拒绝",
    "tool-state-running": "调用中",
    "tool-state-done": "已完成",
    "tool-state-error": "失败",
    "tool-state-denied": "被拒绝",
  };
  const { toolTimelineSummary } = runInNewContext(
    `${app.slice(start, end)}; ({ toolTimelineSummary })`,
    { t: (key: string) => translations[key] ?? key },
  ) as {
    toolTimelineSummary: (rows: Array<{ tool: string; phase?: string; isError?: boolean; denied?: boolean }>) => {
      countLabel: string;
      activityLabel: string;
      tone: string;
    };
  };
  const summarize = (rows: Array<{ tool: string; phase?: string; isError?: boolean; denied?: boolean }>) => ({
    ...toolTimelineSummary(rows),
  });

  assert.deepEqual(summarize([
    { tool: "read_file", phase: "completed" },
  ]), {
    countLabel: "1 次",
    activityLabel: "read_file 已完成",
    tone: "done",
  });

  assert.deepEqual(summarize([
    { tool: "search_text", phase: "started" },
  ]), {
    countLabel: "1 次",
    activityLabel: "search_text 调用中",
    tone: "running",
  });

  assert.deepEqual(summarize([
    { tool: "read_file", phase: "completed" },
    { tool: "search_text", phase: "completed", isError: true },
    { tool: "find_files", phase: "completed", denied: true },
    { tool: "search_text", phase: "started" },
  ]), {
    countLabel: "4 次",
    activityLabel: "1 个失败 · 1 个被拒绝 · search_text 调用中",
    tone: "error",
  });

  assert.deepEqual(summarize([
    { tool: "search_text", phase: "completed", isError: true },
  ]), {
    countLabel: "1 次",
    activityLabel: "1 个失败",
    tone: "error",
  });
});

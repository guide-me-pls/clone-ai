/**
 * Regression coverage for the file-change card: per-file stats, self-explanatory
 * file names, focused trace opening, and the legacy payload fallback.
 *
 * 文件改动卡片的回归覆盖：逐文件统计、自解释文件名、聚焦打开轨迹，以及旧数据回退。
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

/** Cuts one top-level function out of app.js, matching the sidebar regression test.
 * 从 app.js 中切出一个顶层函数，与侧栏回归测试的做法一致。 */
function sliceFunction(source: string, name: string): string {
  const declaration = source.indexOf(`function ${name}(`);
  assert.ok(declaration >= 0, `${name} must exist in apps/desktop/ui/app.js`);
  const start = source.slice(Math.max(0, declaration - 6), declaration) === "async "
    ? declaration - 6
    : declaration;
  const close = source.indexOf("\n}\n", declaration);
  assert.ok(close > declaration, `${name} must be a top-level function in apps/desktop/ui/app.js`);
  return source.slice(start, close + 3);
}

function loadFileChangeCards(source: string) {
  return runInNewContext(`${sliceFunction(source, "fileChangeCards")}; fileChangeCards`, {
    escape: escapeHtml,
    statusMeta: (status: string) => ({ label: status === "completed" ? "已完成" : status, dot: status }),
  }) as (session: unknown) => string;
}

const appSource = await read("app.js");

test("file-change rows carry per-file stats, split names, bars and accessible labels", () => {
  const fileChangeCards = loadFileChangeCards(appSource);
  const markup = fileChangeCards({
    fileChanges: [{
      runId: "run-1",
      title: "修改 <配置>",
      status: "completed",
      revision: 7,
      total: 2,
      paths: ["src/desktop/app.ts", "README.md"],
      pending: false,
      undone: 0,
      files: [
        { id: 11, path: "src/desktop/app.ts", additions: 6, deletions: 2, status: "M", state: "applied" },
        { id: 12, path: "README.md", additions: 2, deletions: 0, status: "M", state: "applied" },
      ],
      totals: { additions: 8, deletions: 2 },
    }],
  });

  assert.match(markup, /class="run-change-heading">已修改 2 个文件</);
  assert.match(markup, /class="run-change-totals"><span class="change-added">\+8<\/span><span class="change-removed">−2<\/span>/);
  assert.match(markup, /data-change-title="修改 &lt;配置&gt;"/);
  assert.match(markup, /data-change-action="view"/);
  assert.doesNotMatch(markup, /run-change-state/);
  assert.match(markup, /class="run-change-actions run-change-actions-secondary"/);
  assert.match(markup, /data-change-action="undo"/);

  assert.match(markup, /data-change-open-file="11"/);
  assert.match(markup, /data-change-open-file="12"/);
  assert.match(markup, /data-change-path="src\/desktop\/app\.ts"/);
  assert.match(markup, /title="src\/desktop\/app\.ts"/);
  assert.match(markup, /<span class="run-change-dir">src\/desktop\/<\/span><strong class="run-change-base">app\.ts<\/strong>/);
  assert.match(markup, /aria-label="查看 src\/desktop\/app\.ts 的差异，新增 6 行，删除 2 行"/);
  assert.match(markup, /<span class="run-change-bar" aria-hidden="true"><i class="run-change-bar-add" style="width:75%"><\/i><i class="run-change-bar-del" style="width:25%"><\/i><\/span>/);
  assert.match(markup, /<span class="run-change-counts"><span class="change-added">\+6<\/span><span class="change-removed">−2<\/span><\/span>/);

  const readmeRow = markup.slice(markup.indexOf('data-change-open-file="12"'));
  assert.match(readmeRow, /<strong class="run-change-base">README\.md<\/strong>/);
  assert.doesNotMatch(readmeRow, /run-change-dir/);
  assert.match(readmeRow, /style="width:25%"/);
  assert.match(readmeRow, /style="width:0%"/);
  assert.match(readmeRow, /aria-label="查看 README\.md 的差异，新增 2 行，删除 0 行"/);
});

test("file-change rows cap at twenty and report the remaining count", () => {
  const fileChangeCards = loadFileChangeCards(appSource);
  const files = Array.from({ length: 22 }, (_, index) => ({
    id: index + 1,
    path: `src/file-${index + 1}.ts`,
    additions: 1,
    deletions: 0,
    status: "M",
    state: "applied",
  }));
  const markup = fileChangeCards({
    fileChanges: [{
      runId: "run-2", title: "批量修改", status: "completed", revision: 3,
      total: files.length, paths: files.slice(0, 3).map(file => file.path), pending: false, undone: 0,
      files, totals: { additions: files.length, deletions: 0 },
    }],
  });
  assert.equal(markup.match(/data-change-open-file=/g)?.length, 20);
  assert.match(markup, /另有 2 个文件/);
  assert.doesNotMatch(markup, /data-change-open-file="21"/);
});

test("binary, truncated and untracked rows show notes instead of counts", () => {
  const fileChangeCards = loadFileChangeCards(appSource);
  const markup = fileChangeCards({
    fileChanges: [{
      runId: "run-3", title: "特殊文件", status: "completed", revision: 4,
      total: 3, paths: ["assets/logo.bin", "big.txt", "secret.txt"], pending: false, undone: 0,
      files: [
        { id: 1, path: "assets/logo.bin", additions: 0, deletions: 0, status: "M", state: "applied", binary: true },
        { id: 2, path: "big.txt", additions: 0, deletions: 0, status: "M", state: "applied", truncated: true },
        { id: 3, path: "secret.txt", additions: 0, deletions: 0, status: "A", state: "untracked" },
      ],
      totals: { additions: 0, deletions: 0 },
    }],
  });
  assert.doesNotMatch(markup, /run-change-totals/);
  assert.doesNotMatch(markup, /run-change-bar/);
  assert.doesNotMatch(markup, /run-change-counts/);
  assert.match(markup, /class="run-change-file-note">二进制\/大文件</);
  assert.match(markup, /class="run-change-file-note">差异过大</);
  assert.match(markup, /class="run-change-file-note">未跟踪</);
  assert.match(markup, /aria-label="查看 assets\/logo\.bin 的差异，二进制\/大文件"/);
  assert.match(markup, /data-change-state="untracked"/);
});

test("pending and undone rows carry state labels and the header names non-default states", () => {
  const fileChangeCards = loadFileChangeCards(appSource);
  const pending = fileChangeCards({
    fileChanges: [{
      runId: "run-4", title: "中断写入", status: "failed", revision: 5,
      total: 1, paths: ["src/a.ts"], pending: true, undone: 0,
      files: [{ id: 1, path: "src/a.ts", additions: 0, deletions: 0, status: "M", state: "pending", truncated: true }],
      totals: { additions: 0, deletions: 0 },
    }],
  });
  assert.match(pending, /class="run-change-state">中断待核对</);
  assert.match(pending, /data-change-state="pending"/);
  assert.match(pending, /class="run-change-file-state">待核对</);

  const partial = fileChangeCards({
    fileChanges: [{
      runId: "run-5", title: "部分撤销", status: "completed", revision: 6,
      total: 2, paths: ["src/a.ts", "src/b.ts"], pending: false, undone: 1,
      files: [
        { id: 1, path: "src/a.ts", additions: 3, deletions: 1, status: "M", state: "applied" },
        { id: 2, path: "src/b.ts", additions: 1, deletions: 1, status: "M", state: "undone" },
      ],
      totals: { additions: 4, deletions: 2 },
    }],
  });
  assert.match(partial, /class="run-change-state">已撤销 1 个</);
  assert.match(partial, /data-change-state="undone"/);
  assert.match(partial, /class="run-change-file-state">已撤销</);
  assert.match(partial, /data-change-action="redo"/);

  const allUndone = fileChangeCards({
    fileChanges: [{
      runId: "run-6", title: "全部撤销", status: "completed", revision: 7,
      total: 1, paths: ["src/a.ts"], pending: false, undone: 1,
      files: [{ id: 1, path: "src/a.ts", additions: 1, deletions: 1, status: "M", state: "undone" }],
      totals: { additions: 1, deletions: 1 },
    }],
  });
  assert.match(allUndone, /class="run-change-state">已全部撤销</);
  assert.doesNotMatch(allUndone, /data-change-action="undo"/);
});

test("an old server payload without files falls back to the path list", () => {
  const fileChangeCards = loadFileChangeCards(appSource);
  const markup = fileChangeCards({
    fileChanges: [{
      runId: "run-7", title: "旧服务端", status: "completed", revision: 2,
      total: 5, paths: ["a.ts", "b.ts", "c.ts"], pending: false, undone: 0,
    }],
  });
  assert.match(markup, /data-change-title="旧服务端"/);
  assert.match(markup, /data-change-action="view"/);
  assert.match(markup, /<div class="run-change-paths"><code title="a\.ts">a\.ts<\/code>/);
  assert.match(markup, /另有 2 个文件/);
  assert.doesNotMatch(markup, /run-change-files/);
  assert.doesNotMatch(markup, /data-change-open-file/);
  assert.doesNotMatch(markup, /run-change-totals/);
});

test("click routing resolves a file row before an action and threads the file id", async () => {
  const clickStart = appSource.indexOf("function handleChangeClick");
  const clickEnd = appSource.indexOf("function closeWorkbenchTrace", clickStart);
  assert.ok(clickStart >= 0 && clickEnd > clickStart, "handleChangeClick must exist");
  const clickSource = appSource.slice(clickStart, clickEnd);
  const rowLookup = clickSource.indexOf('closest("[data-change-open-file]")');
  const actionLookup = clickSource.indexOf('closest("[data-change-action]")');
  assert.ok(rowLookup >= 0 && actionLookup > rowLookup, "file rows must resolve before action buttons");
  assert.match(clickSource, /openWorkbenchTrace\(\{ runId, title, fileId \}\)/);
  assert.match(clickSource, /panel\.dataset\.changeTitle/);
  assert.match(clickSource, /if \(action === "view"\) return show\(undefined\)/);

  const openStart = appSource.indexOf("function openWorkbenchTrace");
  const openEnd = appSource.indexOf("function renderWorkbenchRunDiff", openStart);
  assert.ok(openStart >= 0 && openEnd > openStart, "openWorkbenchTrace must exist");
  assert.match(appSource.slice(openStart, openEnd), /renderWorkbenchRunDiff\(diffResult, selection\.fileId\)/);

  const renderStart = appSource.indexOf("function renderWorkbenchRunDiff");
  const renderEnd = appSource.indexOf("function closeWorkbenchTrace", renderStart);
  const renderSource = appSource.slice(renderStart, renderEnd);
  assert.match(renderSource, /recordedChangeMarkup\(result, files, fileId\)/);
  assert.match(renderSource, /scrollIntoView\(\{ block: "start" \}\)/);

  const recordedChangeMarkup = runInNewContext(
    `${sliceFunction(appSource, "recordedChangeMarkup")}; recordedChangeMarkup`,
    {
      escape: escapeHtml,
      diffMarkup: (code: string) => `<div class="diff">${escapeHtml(code)}</div>`,
    },
  ) as (run: unknown, files: unknown[], focusFileId?: number) => string;
  const files = [
    { id: 11, path: "a.ts", status: "M", state: "applied", additions: 1, deletions: 0, diff: "@@ -1 +1 @@\n-a\n+b" },
    { id: 12, path: "b.ts", status: "M", state: "applied", additions: 2, deletions: 0, diff: "@@ -1 +1 @@\n-a\n+b" },
  ];
  const run = { runId: "run-1", revision: 7, mutable: true, status: "completed", files };

  const unfocused = recordedChangeMarkup(run, files);
  assert.equal(unfocused.match(/<details class="workbench-diff-file" data-change-file-id="\d+" open>/g)?.length, 2);
  assert.doesNotMatch(unfocused, /is-target/);

  const focused = recordedChangeMarkup(run, files, 12);
  assert.match(focused, /<details class="workbench-diff-file" data-change-file-id="11">/);
  assert.match(focused, /<details class="workbench-diff-file is-target" data-change-file-id="12" open>/);

  const missing = recordedChangeMarkup(run, files, 99);
  assert.equal(missing.match(/<details class="workbench-diff-file" data-change-file-id="\d+" open>/g)?.length, 2);
  assert.doesNotMatch(missing, /is-target/);

  const scrollCalls: unknown[] = [];
  const rendered = runInNewContext(
    `class HTMLElement {}
     const host = new HTMLElement();
     host.innerHTML = "";
     host.querySelector = (selector) => selector === ".workbench-diff-file.is-target" && host.innerHTML.includes("is-target")
       ? { scrollIntoView: (options) => scrollCalls.push(options) }
       : null;
     const escape = (value) => String(value ?? "").replace(/[&<>'"]/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" }[character]));
     const diffMarkup = (code) => "<div class=\\"diff\\">" + escape(code) + "</div>";
     const $ = (id) => id === "workbench-trace-diff" ? host : null;
     ${renderSource};
     ({ render: renderWorkbenchRunDiff, host })`,
    { scrollCalls },
  ) as { render: (result: Record<string, unknown>, fileId?: number) => void; host: { innerHTML: string } };
  rendered.render({ available: true, source: "recorded", runId: "run-1", revision: 7, mutable: true, files }, 12);
  assert.equal(JSON.stringify(scrollCalls), JSON.stringify([{ block: "start" }]));
  assert.match(rendered.host.innerHTML, /data-change-file-id="12"/);
  rendered.render({ available: true, source: "recorded", runId: "run-1", revision: 7, mutable: true, files }, 99);
  assert.equal(scrollCalls.length, 1);
  rendered.render({ available: true, source: "recorded", runId: "run-1", revision: 7, mutable: true, files });
  assert.equal(scrollCalls.length, 1);
});

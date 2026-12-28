/**
 * Outcome-first Workbench regressions: no diff manager, a readable file viewer
 * for ordinary text files, wrapped long lines, and a clean final-result panel.
 * 结果优先工作台的回归覆盖：移除差异管理、普通文本文件可读、长行自动换行，
 * 以及干净的最终效果面板。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";

const ui = join(process.cwd(), "apps", "desktop", "ui");
const read = (name: string): Promise<string> => readFile(join(ui, name), "utf8");

test("the drawer exposes files, trace and commands without any diff surface", async () => {
  const [html, app] = await Promise.all([read("index.html"), read("app.js")]);
  assert.match(html, /data-workbench-dev-tab="files"/);
  assert.match(html, /data-workbench-dev-tab="trace"/);
  assert.match(html, /data-workbench-dev-tab="commands"/);
  assert.doesNotMatch(html, /data-workbench-dev-tab="changes"|workbench-panel-changes|workbench-tab-changes|workbench-trace-diff|workbench-changes/);
  assert.doesNotMatch(html, /查看差异|本次运行的改动|撤销本次|驳回并撤销/);
  for (const legacy of [
    "fileChangeCards",
    "renderWorkbenchChanges",
    "loadWorkbenchChanges",
    "renderWorkbenchRunDiff",
    "recordedChangeMarkup",
    "handleChangeClick",
    "data-change-action",
    "reject-changes",
  ]) {
    assert.equal(app.includes(legacy), false, `legacy diff surface must be gone: ${legacy}`);
  }
  assert.match(html, /id="workbench-trace-outcome"/);
  assert.match(html, /<details class="workbench-process" id="workbench-trace-process">/);
  assert.match(html, /id="workbench-file-name"/);
  assert.match(html, /id="workbench-file-path"/);
  assert.match(html, /id="workbench-file-copy"/);
  assert.match(html, /id="workbench-file-content"/);
});

test("long shell lines wrap and file paths never clip", async () => {
  const css = await read("redesign.css");
  const rule = (selector: string) => {
    const start = css.lastIndexOf(`\n${selector} {`);
    assert.ok(start >= 0, `${selector} rule must exist`);
    const end = css.indexOf("}", start);
    return css.slice(start + 1, end + 1);
  };
  const codeRule = rule(".workbench-code");
  assert.match(codeRule, /white-space: pre-wrap;/);
  assert.match(codeRule, /overflow-wrap: anywhere;/);
  assert.match(codeRule, /overflow-x: hidden;/);
  const pathRule = rule(".workbench-viewer-path");
  assert.match(pathRule, /white-space: normal;/);
  assert.match(pathRule, /overflow-wrap: anywhere;/);
  assert.doesNotMatch(pathRule, /text-overflow: ellipsis|white-space: nowrap/);
  const viewerRule = rule(".workbench-viewer");
  assert.match(viewerRule, /overflow-y: auto;/);
  const rowRule = rule(".workbench-outcome-row");
  assert.match(rowRule, /grid-template-columns: auto minmax\(0, 1fr\);/);
  const actionsRule = rule(".workbench-outcome-actions");
  assert.match(actionsRule, /flex-wrap: wrap;/);
  assert.match(css, /\.workbench-outcome-btn--primary \{[^}]*background: var\(--qw-accent-soft\)/);
  assert.match(css, /html\[data-theme="dark"\] \.workbench-code \{ background: #14161a; \}/);
});

test("the file viewer opens ordinary text and reports missing, oversized and binary errors", async () => {
  const app = await read("app.js");
  const start = app.indexOf("let activeWorkbenchFile;");
  const end = app.indexOf("async function loadWorkbenchCommands", start);
  assert.ok(start >= 0 && end > start, "openWorkbenchFile must exist");
  class FakeElement {
    hidden = false;
    textContent = "";
    title = "";
    dataset: Record<string, string> = {};
  }
  const elements = new Map<string, FakeElement>();
  for (const id of ["workbench-file-list", "workbench-file-viewer", "workbench-file-content", "workbench-file-name", "workbench-file-meta", "workbench-file-path"]) {
    elements.set(id, new FakeElement());
  }
  elements.get("workbench-file-list")!.hidden = false;
  elements.get("workbench-file-viewer")!.hidden = true;
  let nextResponse: unknown = {
    text: "node_modules/\n.DS_Store\n",
    bytes: 23,
    truncated: false,
  };
  let failStatus = 0;
  const state = {
    workbenchFiles: [
      { path: ".gitignore", value: ".gitignore", root: "/workspace", rootNote: "workspace" },
      { path: "scripts/deploy-long.sh", value: "/workspace/scripts/deploy-long.sh", root: "/workspace", rootNote: "workspace" },
      { path: "assets/logo.png", value: "/workspace/assets/logo.png", root: "/workspace", rootNote: "workspace" },
    ],
  };
  const vm = runInNewContext(
    `class FakeElement {}
     const state = stateRef;
     const elements = elementsRef;
     const $ = (id) => elements.get(id) ?? null;
     const t = (key) => ({
       "workbench-file-loading": "正在读取文件…",
       "workbench-file-truncated": "已截断",
       "workbench-file-error-missing": "文件已不存在，可能已被移动或删除。",
       "workbench-file-error-too-large": "文件太大，无法在侧栏预览。",
       "workbench-file-error-binary": "这个文件不是可预览的文本文件。",
       "workbench-file-error": "读取文件失败。",
     }[key] ?? key);
     const formatBytes = (bytes) => bytes + " B";
     const api = async () => {
       if (failStatus > 0) {
         const error = new Error("request failed");
         error.status = failStatus;
         throw error;
       }
       return nextResponse;
     };
     ${app.slice(start, end)};
     ({ openWorkbenchFile, closeWorkbenchFile, state })`,
    {
      HTMLElement: FakeElement,
      elementsRef: elements,
      stateRef: state,
      get failStatus() { return failStatus; },
      get nextResponse() { return nextResponse; },
    },
  ) as {
    openWorkbenchFile: (index: number) => Promise<void>;
    closeWorkbenchFile: () => void;
    state: typeof state;
  };
  await vm.openWorkbenchFile(0);
  assert.equal(elements.get("workbench-file-list")!.hidden, true);
  assert.equal(elements.get("workbench-file-viewer")!.hidden, false);
  assert.equal(elements.get("workbench-file-name")!.textContent, ".gitignore");
  assert.equal(elements.get("workbench-file-name")!.title, ".gitignore");
  assert.equal(elements.get("workbench-file-path")!.textContent, ".gitignore");
  assert.equal(elements.get("workbench-file-path")!.title, ".gitignore");
  assert.equal(elements.get("workbench-file-content")!.textContent, "node_modules/\n.DS_Store\n");
  assert.equal(elements.get("workbench-file-content")!.dataset.state, "ready");
  assert.equal(elements.get("workbench-file-meta")!.textContent, "23 B");
  assert.doesNotMatch(elements.get("workbench-file-content")!.textContent, /not a supported text document/i);

  vm.closeWorkbenchFile();
  assert.equal(elements.get("workbench-file-list")!.hidden, false);
  assert.equal(elements.get("workbench-file-viewer")!.hidden, true);

  nextResponse = { text: "#!/bin/sh\necho " + "x".repeat(500), bytes: 999, truncated: true };
  await vm.openWorkbenchFile(1);
  assert.equal(elements.get("workbench-file-name")!.textContent, "deploy-long.sh");
  assert.equal(elements.get("workbench-file-path")!.textContent, "scripts/deploy-long.sh");
  assert.equal(elements.get("workbench-file-path")!.title, "/workspace/scripts/deploy-long.sh");
  assert.equal(elements.get("workbench-file-content")!.dataset.state, "ready");
  assert.equal(elements.get("workbench-file-meta")!.textContent, "999 B · 已截断");

  failStatus = 415;
  await vm.openWorkbenchFile(2);
  assert.equal(elements.get("workbench-file-content")!.dataset.state, "error");
  assert.equal(elements.get("workbench-file-content")!.textContent, "这个文件不是可预览的文本文件。");
  failStatus = 404;
  await vm.openWorkbenchFile(2);
  assert.equal(elements.get("workbench-file-content")!.textContent, "文件已不存在，可能已被移动或删除。");
  failStatus = 413;
  await vm.openWorkbenchFile(2);
  assert.equal(elements.get("workbench-file-content")!.textContent, "文件太大，无法在侧栏预览。");

  assert.match(app, /\$\("workbench-file-back"\)\?\.addEventListener\("click", closeWorkbenchFile\)/);
  assert.match(app, /\$\("workbench-file-copy"\)\?\.addEventListener\("click", \(\) => \{[\s\S]*?copyText\(String\(activeWorkbenchFile\.value \?\? activeWorkbenchFile\.path \?\? ""\)/);
});

test("trace no longer offers undo or diff controls and the outcome panel stays link-first", async () => {
  const [html, app] = await Promise.all([read("index.html"), read("app.js")]);
  const outcome = html.slice(html.indexOf('id="workbench-trace-viewer"'), html.indexOf('id="workbench-trace-list"'));
  assert.match(outcome, /id="workbench-trace-outcome"/);
  assert.match(outcome, /id="workbench-trace-process"/);
  assert.doesNotMatch(outcome, /diff|撤销|redo|undo/i);
  const renderStart = app.indexOf("function renderWorkbenchTraceOutcome");
  const renderEnd = app.indexOf("function renderWorkbenchTraceSteps", renderStart);
  assert.ok(renderStart >= 0 && renderEnd > renderStart, "renderWorkbenchTraceOutcome must exist");
  const source = app.slice(renderStart, renderEnd);
  assert.match(source, /data-outcome-copy=/);
  assert.match(source, /data-outcome-open=/);
  assert.match(source, /data-outcome-reveal=/);
  assert.match(source, /data-open-local-workspace/);
  assert.doesNotMatch(source, /data-change-action|undo|reject-changes|renderWorkbenchRunDiff/);
  const openStart = app.indexOf("async function openWorkbenchTrace");
  const openEnd = app.indexOf("async function openLocalWorkspace", openStart);
  const openSource = app.slice(openStart, openEnd);
  assert.match(openSource, /process\.open = false/);
  assert.doesNotMatch(openSource, /\/diff|reject-changes|undo|redo/);
});

/**
 * Regression coverage for conversation reflow: the bottom anchor survives
 * Workbench/sidebar/composer layout changes without overriding an intentional
 * scroll-up, and narrow layouts keep floating controls out of the reading
 * column while long paths stay inside their cards.
 *
 * 对话重排的回归覆盖：工作台/侧栏/输入区变化后仍保持贴底锚点，但绝不覆盖主动上滚；
 * 窄布局让悬浮按钮退出阅读列，并让长路径留在卡片内。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";

const ui = join(process.cwd(), "apps", "desktop", "ui");
const read = (name: string): Promise<string> => readFile(join(ui, name), "utf8");

test("bottom anchor is re-applied after reflow unless the owner scrolled up", async () => {
  const app = await read("app.js");
  const start = app.indexOf("const SCROLL_BOTTOM_THRESHOLD = 28;");
  const end = app.indexOf("function rememberDisclosureScrolls", start);
  assert.ok(start >= 0 && end > start, "scroll anchor helpers must exist");

  type FakeViewport = { scrollHeight: number; clientHeight: number; scrollTop: number };
  const viewport: FakeViewport = { scrollHeight: 2000, clientHeight: 600, scrollTop: 1400 };
  const scrollBottom = {
    visible: false,
    classList: {
      toggle(name: string, force: boolean): void {
        if (name === "visible") scrollBottom.visible = force;
      },
    },
  };
  const state = {
    selectedId: "conversation-1",
    scrollPositions: new Map<string, { top: number; anchor: string }>([
      ["conversation-1", { top: 1400, anchor: "bottom" }],
    ]),
  };
  const api = runInNewContext(
    `${app.slice(start, end)}; ({ rememberCurrentScroll, keepConversationBottomOnResize })`,
    {
      state,
      $: (id: string) => (id === "conversation" ? viewport : id === "scroll-bottom" ? scrollBottom : undefined),
      updateScrollBottom: () => {
        const far = viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop > 160;
        scrollBottom.classList.toggle("visible", far);
      },
    },
  ) as {
    rememberCurrentScroll: () => void;
    keepConversationBottomOnResize: (target?: FakeViewport) => void;
  };

  assert.equal(viewport.scrollTop, 1400);
  api.keepConversationBottomOnResize(viewport);
  assert.equal(viewport.scrollTop, 1400);
  assert.equal(scrollBottom.visible, false);

  // Width shrink wraps text taller: the saved bottom anchor re-pins to the new max.
  // 列变窄令文本换行变高：保存的贴底锚点重新固定到新的最大滚动位置。
  viewport.scrollHeight = 2600;
  api.keepConversationBottomOnResize(viewport);
  assert.equal(viewport.scrollTop, 2000);
  assert.deepEqual(JSON.parse(JSON.stringify(state.scrollPositions.get("conversation-1"))), { top: 2000, anchor: "bottom" });
  assert.equal(scrollBottom.visible, false);

  // A deliberate scroll-up records an offset anchor and must survive later reflow.
  // 主动上滚记录 offset 锚点，之后的布局重排不得把它拉回底部。
  viewport.scrollTop = 900;
  api.rememberCurrentScroll();
  assert.equal(state.scrollPositions.get("conversation-1")?.anchor, "offset");
  viewport.scrollHeight = 3200;
  api.keepConversationBottomOnResize(viewport);
  assert.equal(viewport.scrollTop, 900);
  assert.equal(state.scrollPositions.get("conversation-1")?.anchor, "offset");
  assert.equal(scrollBottom.visible, true);

  // Reaching the bottom records a bottom anchor before the next reflow.
  // 到达底部时记录贴底锚点，后续内容变高仍应保持贴底。
  state.scrollPositions.clear();
  viewport.scrollHeight = 2000;
  viewport.scrollTop = 1400;
  api.rememberCurrentScroll();
  viewport.scrollHeight = 2500;
  api.keepConversationBottomOnResize(viewport);
  assert.equal(viewport.scrollTop, 1900);
  assert.deepEqual(JSON.parse(JSON.stringify(state.scrollPositions.get("conversation-1"))), { top: 1900, anchor: "bottom" });
});

test("a ResizeObserver watches both the conversation viewport and its content", async () => {
  const app = await read("app.js");
  assert.match(app, /const conversationResize = new ResizeObserver\(\(\) => keepConversationBottomOnResize\(conversationViewport\)\)/);
  assert.match(app, /conversationResize\.observe\(conversationViewport\)/);
  assert.match(app, /conversationResize\.observe\(conversationInner\)/);
});

test("narrow-workspace floating controls reserve a lane and long paths stay inside cards", async () => {
  const redesign = await read("redesign.css");
  const workbench = await read("workbench.css");

  assert.match(
    redesign,
    /@media \(min-width: 761px\) \{\s*@container \(max-width: 975px\) \{[\s\S]*?\.scroll-bottom \{[\s\S]*?width: 34px;[\s\S]*?font-size: 0;/,
  );
  assert.match(
    redesign,
    /@container \(max-width: 859px\) \{\s*\.conversation \{ padding-right: 56px; padding-left: 56px; \}[\s\S]*?\.log-basis-open \{ margin-right: 0; \}/,
  );
  assert.match(workbench, /\.run-change-paths \{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  assert.match(workbench, /\.run-change-paths code \{[^}]*display:\s*block;[^}]*min-width:\s*0;/);
  assert.match(workbench, /\.workbench-diff-file summary code \{[^}]*min-width:\s*0;/);
  assert.match(workbench, /\.workbench-viewer-head b \{[^}]*min-width:\s*0;/);
});

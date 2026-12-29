/**
 * Composer single-action contract: one button switches between send and stop
 * instead of showing two adjacent controls while a turn runs.
 * 输入框单一操作按钮契约：运行中由同一个按钮在发送与停止之间切换，而不是并排显示两个控件。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";

const read = (path: string) => readFile(join(process.cwd(), path), "utf8");

test("the composer has one action button with both send and stop icons", async () => {
  const [html, css] = await Promise.all([
    read("apps/desktop/ui/index.html"),
    read("apps/desktop/ui/redesign.css"),
  ]);
  const form = html.slice(html.indexOf('<form class="composer"'), html.indexOf("</form>", html.indexOf('<form class="composer"')) + 7);
  assert.equal((form.match(/id="submit"/g) ?? []).length, 1, "the composer must expose exactly one primary action button");
  assert.doesNotMatch(form, /id="stop-turn"/, "the separate stop button must be removed");
  assert.match(form, /id="submit"[^>]*type="submit"[^>]*data-action="send"/);
  const action = form.slice(form.indexOf('id="submit"'), form.indexOf("</button>", form.indexOf('id="submit"')));
  assert.match(action, /class="send-icon"/);
  assert.match(action, /class="stop-icon"/);
  assert.match(action, /<rect x="7\.5" y="7\.5" width="9" height="9" rx="2\.25"\/>/);
  assert.match(css, /\.composer \.send svg,\s*\.composer \.stop svg \{[\s\S]*?grid-area: 1 \/ 1;/);
  assert.match(css, /\.composer \.send \.stop-icon,\s*\.composer \.stop \.send-icon \{[\s\S]*?opacity: 0;/);
  assert.match(css, /\.composer \.send,\s*\.composer \.stop \{[\s\S]*?width: 36px;[\s\S]*?height: 36px;[\s\S]*?border-radius: 50%;/);
});

test("the single action button switches between stop and send from the running draft state", async () => {
  const app = await read("apps/desktop/ui/app.js");
  const start = app.indexOf("function composerDraftHasContent");
  const end = app.indexOf("async function createSession", start);
  assert.ok(start >= 0 && end > start);
  const submit = {
    hidden: true,
    disabled: true,
    type: "submit",
    dataset: { action: "send" } as Record<string, string>,
    classes: new Set<string>(["send"]),
    attrs: new Map<string, string>([["data-i18n", "send"], ["aria-label", "send"]]),
    classList: {
      toggle(name: string, value: boolean) {
        if (value) submit.classes.add(name);
        else submit.classes.delete(name);
      },
    },
    getAttribute(name: string) { return submit.attrs.get(name) ?? null; },
    setAttribute(name: string, value: string) { submit.attrs.set(name, value); },
  };
  const query = { value: "" };
  const state = { routing: false, locale: "zh-CN", attachments: [], attachmentsPending: [] };
  let running = false;
  let stopped = 0;
  const api = runInNewContext(
    `${app.slice(start, end)}; ({ syncComposerSendState, handleComposerActionClick })`,
    {
      $: (id: string) => id === "submit" ? submit : id === "query" ? query : undefined,
      state,
      t: (key: string) => key,
      currentStream: () => running ? { stop() {} } : undefined,
      stopActiveTurn: () => { stopped += 1; },
    },
  ) as {
    syncComposerSendState: () => void;
    handleComposerActionClick: (event: { currentTarget: typeof submit; preventDefault: () => void }) => void;
  };

  api.syncComposerSendState();
  assert.equal(submit.dataset.action, "send");
  assert.equal(submit.type, "submit");

  running = true;
  api.syncComposerSendState();
  assert.equal(submit.dataset.action, "stop", "an empty draft while running turns the button into stop");
  assert.equal(submit.type, "button");
  assert.equal(submit.classes.has("stop"), true);
  assert.equal(submit.classes.has("send"), false);
  assert.equal(submit.disabled, false);
  assert.equal(submit.getAttribute("aria-label"), "stop-turn");

  query.value = "补充";
  api.syncComposerSendState();
  assert.equal(submit.dataset.action, "send", "a draft while running turns the same button back into send/queue");
  assert.equal(submit.type, "submit");
  assert.equal(submit.getAttribute("aria-label"), "send");

  let prevented = 0;
  api.handleComposerActionClick({ currentTarget: submit, preventDefault: () => { prevented += 1; } });
  assert.equal(stopped, 0, "send mode must not stop the turn");
  assert.equal(prevented, 0);

  query.value = "";
  api.syncComposerSendState();
  api.handleComposerActionClick({ currentTarget: submit, preventDefault: () => { prevented += 1; } });
  assert.equal(stopped, 1, "stop mode click stops the active turn");
  assert.equal(prevented, 1);
});

test("Escape remains the stop shortcut while a turn is running", async () => {
  const app = await read("apps/desktop/ui/app.js");
  assert.match(app, /if \(event\.key === "Escape" && !state\.commandPaletteOpen && currentStream\(\) !== undefined\) \{ event\.preventDefault\(\); stopActiveTurn\(\); \}/);
  const start = app.indexOf("function composerHintText");
  const end = app.indexOf("function syncComposerHint", start);
  assert.ok(start >= 0 && end > start);
  const hint = runInNewContext(`${app.slice(start, end)}; composerHintText`, {
    state: { locale: "zh-CN" },
    t: (key: string) => key,
  }) as (running: boolean) => { key: string; text: string };
  assert.match(hint(true).text, /Esc 停止/);
  assert.doesNotMatch(hint(false).text, /Esc 停止/);
});

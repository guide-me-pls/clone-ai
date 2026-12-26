/**
 * Regression reproduction: autonomy-toggle-uses-in-page-confirm
 *
 * In the macOS desktop app the "开启无人值守" button did nothing: the click
 * handler gated PATCH /api/autonomy behind `window.confirm(tAuto.enableConfirm)`,
 * and the WKWebView (apps/desktop/macos/main.swift) implements no
 * runJavaScriptConfirmPanelWithMessage callback, so the native confirm is
 * suppressed and returns false before any request is sent. Every other
 * confirmation in the app uses the in-page `#confirm-modal` DOM modal through
 * `confirmDialog(message, okLabel)`.
 *
 * This is a static contract regression: it reads apps/desktop/ui/app.js,
 * locates the autonomy toggle handler, and requires the in-page awaited modal
 * gate while still keeping the enable PATCH behind that confirmation.
 *
 * 回归复现：autonomy-toggle-uses-in-page-confirm
 *
 * 在 macOS 桌面应用中，点击“开启无人值守”没有任何反应：点击处理器把 PATCH /api/autonomy
 * 拦在 `window.confirm(tAuto.enableConfirm)` 之后，而 WKWebView（apps/desktop/macos/main.swift）
 * 没有实现 runJavaScriptConfirmPanelWithMessage 回调，原生确认框被抑制并返回 false，
 * 请求因此不会发出。应用内其他确认都通过 `confirmDialog(message, okLabel)` 使用页内
 * `#confirm-modal` DOM 弹窗。
 *
 * 本用例是静态契约回归：读取 apps/desktop/ui/app.js，定位无人值守开关处理器，要求它使用
 * 页内被 await 的弹窗作为门禁，同时仍然把开启的 PATCH 保留在该确认之后。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

const APP_PATH = join(process.cwd(), "apps", "desktop", "ui", "app.js");
const HTML_PATH = join(process.cwd(), "apps", "desktop", "ui", "index.html");

/**
 * Cuts the `$("autonomy-main-toggle").addEventListener("click", ...)` handler
 * out of app.js. The handler is registered at statement level and ends with
 * the first `\n  });` after the registration.
 *
 * 从 app.js 中切出 `$("autonomy-main-toggle").addEventListener("click", ...)` 处理器。
 * 该处理器在语句层级注册，并以注册之后的第一个 `\n  });` 结束。
 */
function autonomyToggleHandler(source: string): string {
  const anchor = source.indexOf('$("autonomy-main-toggle").addEventListener("click"');
  assert.ok(anchor >= 0, "the autonomy main toggle click handler must exist in apps/desktop/ui/app.js");
  const end = source.indexOf("\n  });", anchor);
  assert.ok(end > anchor, "the autonomy main toggle click handler must be a single statement");
  return source.slice(anchor, end);
}

test("the autonomy toggle uses the awaited in-page confirmDialog, not window.confirm", async () => {
  const source = await readFile(APP_PATH, "utf8");
  const html = await readFile(HTML_PATH, "utf8");
  const handler = autonomyToggleHandler(source);

  // The enable gate must await the in-page confirmDialog with the existing warning text.
  // 开启门禁必须 await 页内 confirmDialog，并沿用既有警示文案。
  assert.match(
    handler,
    /if\s*\(\s*turningOn\s*&&\s*!\(await\s+confirmDialog\(\s*tAuto\.enableConfirm\s*,/,
    "the enable path must await the in-page confirmDialog(tAuto.enableConfirm, okLabel) modal",
  );

  // No browser-native dialog may remain in the autonomy toggle path.
  // 无人值守开关路径中不得残留任何浏览器原生对话框。
  assert.doesNotMatch(handler, /window\.confirm\b/, "window.confirm is suppressed in WKWebView and must not gate the toggle");
  assert.doesNotMatch(handler, /(^|[^.\w])(confirm|alert|prompt)\s*\(/, "no browser-native alert/confirm/prompt may remain");
  assert.doesNotMatch(source, /window\.(confirm|alert|prompt)\s*\(/, "the autonomy UI module must not call browser-native dialogs");

  // The confirmation must still gate the enable PATCH: cancel returns before any request.
  // 确认仍必须挡住开启的 PATCH：取消时在发出任何请求之前返回。
  const gate = handler.search(/await\s+confirmDialog\(/);
  const patch = handler.indexOf('api("/api/autonomy"');
  assert.ok(gate >= 0, "the handler must await confirmDialog");
  assert.ok(patch > gate, "the PATCH /api/autonomy request must come after the confirmation gate");
  assert.match(
    handler.slice(gate, patch),
    /return\s*;/,
    "a cancelled confirmation must return before PATCH /api/autonomy is sent",
  );
  assert.match(handler, /method:\s*"PATCH"/, "the enable request stays a PATCH /api/autonomy");
  assert.match(handler, /JSON\.stringify\(\{\s*enabled:\s*turningOn\s*\}\)/, "the request body stays { enabled: turningOn }");

  // The existing in-page modal contract this handler now depends on.
  // 该处理器现在依赖的既有页内弹窗契约。
  assert.match(html, /id="confirm-modal"/, "index.html must keep the #confirm-modal in-page modal");
  assert.match(source, /function confirmDialog\(message, okLabel\)\s*\{\s*return new Promise\(/, "confirmDialog must stay a Promise-backed in-page modal");
});

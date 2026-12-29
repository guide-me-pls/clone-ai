/**
 * Regression coverage for the compact code-block copy control.
 * 代码块紧凑复制控件的回归覆盖。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";

const ui = join(process.cwd(), "apps", "desktop", "ui");
const read = (name: string): Promise<string> => readFile(join(ui, name), "utf8");

function markdownHelpers(app: string, globals: Record<string, unknown> = {}) {
  const start = app.indexOf("function mdInline(");
  const end = app.indexOf("function messageMarkup(", start);
  assert.ok(start >= 0 && end > start, "richText helpers must sit before messageMarkup");
  const escapeLine = app.match(/^const escape = .*$/m)?.[0];
  assert.ok(escapeLine, "richText escapes through the shared helper");
  return runInNewContext(
    `${escapeLine}\n${app.slice(start, end)}; ({ richText, copyMarkdownCode })`,
    globals,
  ) as {
    richText: (value: string) => string;
    copyMarkdownCode: (button: unknown) => Promise<void>;
  };
}

test("fenced code blocks expose an icon-only copy control with status text", async () => {
  const app = await read("app.js");
  const { richText } = markdownHelpers(app);
  const html = richText("```sh\necho ready\n```");
  assert.match(
    html,
    /<button class="md-copy" type="button" data-copy-code aria-label="复制代码" title="复制代码">/,
  );
  assert.match(html, /<svg class="md-copy-icon"[^>]*viewBox="0 0 24 24"/);
  assert.doesNotMatch(html, /data-copy-code[^>]*>\s*复制\s*<\/button>/);
  assert.match(html, /<span class="md-copy-status sr-only" role="status" aria-live="polite"><\/span>/);
});

test("code copy stays quiet until hover or focus and reserves a right gutter", async () => {
  const css = await read("markdown.css");
  const copyRule = css.match(/\.md-copy\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(copyRule, /position:\s*absolute;/);
  assert.match(copyRule, /width:\s*28px;/);
  assert.match(copyRule, /height:\s*28px;/);
  assert.match(copyRule, /border:\s*0;/);
  assert.match(copyRule, /opacity:\s*0;/);
  assert.match(copyRule, /pointer-events:\s*none;/);
  assert.match(css, /\.md-code\s*\{[^}]*padding:\s*12px 44px 12px 14px;/);
  assert.match(
    css,
    /\.md-code-wrap:hover\s*>\s*\.md-copy,\s*\.md-code-wrap:focus-within\s*>\s*\.md-copy,\s*\.md-copy\[data-copied="true"\]\s*\{[^}]*opacity:\s*1;[^}]*pointer-events:\s*auto;/,
  );
  assert.match(
    css,
    /@media\s*\(hover:\s*none\),\s*\(pointer:\s*coarse\)\s*\{\s*\.md-copy\s*\{[^}]*opacity:\s*1;[^}]*pointer-events:\s*auto;/,
  );
});

test("copying a code block switches to a check icon and restores after feedback", async () => {
  const [app, audit] = await Promise.all([read("app.js"), read("audit.js")]);
  const copiedValues: string[] = [];
  const announced: string[] = [];
  const scheduledRef: { current: { callback: () => void; delay: number } | null } = { current: null };
  const { copyMarkdownCode } = markdownHelpers(app, {
    navigator: {
      clipboard: {
        writeText: async (value: string) => {
          copiedValues.push(value);
        },
      },
    },
    announce: (message: string) => {
      announced.push(message);
    },
    window: {
      setTimeout(callback: () => void, delay: number) {
        scheduledRef.current = { callback, delay };
        return 1;
      },
      clearTimeout() {},
    },
  });
  const attributes = new Map<string, string>();
  const status = { textContent: "" };
  const code = { textContent: "echo ready\n" };
  const button = {
    dataset: {} as Record<string, string>,
    innerHTML: "",
    isConnected: true,
    parentElement: {
      querySelector(selector: string) {
        if (selector === "code, .md-diff__body") return code;
        if (selector === ".md-copy-status") return status;
        return null;
      },
    },
    setAttribute(name: string, value: string) {
      attributes.set(name, value);
    },
    getAttribute(name: string) {
      return attributes.get(name);
    },
  };
  await copyMarkdownCode(button);
  assert.deepEqual(copiedValues, ["echo ready\n"]);
  assert.deepEqual(announced, []);
  assert.equal(button.dataset.copied, "true");
  assert.match(button.innerHTML, /M20 6 9 17l-5-5/);
  assert.equal(attributes.get("aria-label"), "已复制");
  assert.equal(attributes.get("title"), "已复制");
  assert.equal(status.textContent, "已复制");
  assert.equal(scheduledRef.current?.delay, 1500);
  scheduledRef.current?.callback();
  assert.equal(button.dataset.copied, undefined);
  assert.match(button.innerHTML, /M5 15H4a2 2 0 0 1-2-2V4/);
  assert.equal(attributes.get("aria-label"), "复制代码");
  assert.equal(attributes.get("title"), "复制代码");
  assert.equal(status.textContent, "");
  assert.match(app, /window\.copyMarkdownCode = copyMarkdownCode;/);
  assert.match(audit, /window\.copyMarkdownCode\?\.\(el\)/);
});

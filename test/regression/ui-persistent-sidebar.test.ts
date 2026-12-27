/**
 * Regression coverage for persistent sidebar navigation across top-level pages
 * and the accented New request action.
 * 顶层页面常驻可点击侧栏与新请求强调色的回归覆盖。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";

const UI = join(process.cwd(), "apps", "desktop", "ui");
const readUi = (name: string): Promise<string> => readFile(join(UI, name), "utf8");

function sliceFunction(source: string, name: string): string {
  const declaration = source.indexOf(`function ${name}(`);
  assert.ok(declaration >= 0, `${name} must exist in apps/desktop/ui/app.js`);
  const isAsync = source.slice(Math.max(0, declaration - 6), declaration) === "async ";
  const start = isAsync ? declaration - 6 : declaration;
  const lineStart = source.lastIndexOf("\n", start) + 1;
  const indent = source.slice(lineStart, start);
  const close = source.indexOf(`\n${indent}}\n`, declaration);
  assert.ok(close > declaration, `${name} must have a balanced body in apps/desktop/ui/app.js`);
  return source.slice(start, close + indent.length + 3);
}

test("top-level pages inert the workspace without blocking the sidebar", async () => {
  const source = sliceFunction(await readUi("app.js"), "setModalInert");
  const result = runInNewContext(
    `
      class HTMLElement { constructor(label) { this.label = label; this.inert = false; } }
      const regions = {
        shell: new HTMLElement("shell"),
        sidebar: new HTMLElement("sidebar"),
        workspace: new HTMLElement("workspace"),
        workbench: new HTMLElement("workbench"),
      };
      const modals = {};
      for (const id of ["settings-modal", "schedule-modal", "confirm-modal", "command-palette", "workbench-modal"]) {
        modals[id] = { value: "true", getAttribute(name) { return name === "aria-hidden" ? this.value : null; } };
      }
      const classes = new Set();
      const document = {
        querySelector: (selector) => ({
          ".app-shell": regions.shell,
          ".sidebar": regions.sidebar,
          ".workspace": regions.workspace,
          ".workbench": regions.workbench,
        }[selector] ?? null),
        body: { classList: { toggle: (name, on) => { if (on) classes.add(name); else classes.delete(name); } } },
      };
      const $ = (id) => modals[id];
      ${source}
      ({ setModalInert, regions, modals, classes })
    `,
    {},
  ) as {
    setModalInert: (active: boolean) => void;
    regions: Record<"shell" | "sidebar" | "workspace" | "workbench", { inert: boolean }>;
    modals: Record<string, { value: string }>;
    classes: Set<string>;
  };

  for (const id of ["workbench-modal", "settings-modal", "schedule-modal"]) {
    for (const modal of Object.values(result.modals)) modal.value = "true";
    result.modals[id]!.value = "false";
    result.setModalInert(true);
    assert.equal(result.regions.shell.inert, false, `${id} must not make the app shell inert`);
    assert.equal(result.regions.sidebar.inert, false, `${id} must leave the sidebar interactive`);
    assert.equal(result.regions.workspace.inert, true, `${id} must inert the covered workspace`);
    assert.equal(result.regions.workbench.inert, true, `${id} must inert the developer workbench rail`);
    assert.equal(result.classes.has("modal-open"), true);
  }

  for (const modal of Object.values(result.modals)) modal.value = "true";
  result.setModalInert(false);
  assert.equal(result.regions.shell.inert, false);
  assert.equal(result.regions.workspace.inert, false);
  assert.equal(result.classes.has("modal-open"), false);

  for (const id of ["confirm-modal", "command-palette"]) {
    for (const modal of Object.values(result.modals)) modal.value = "true";
    result.modals[id]!.value = "false";
    result.setModalInert(true);
    assert.equal(result.regions.shell.inert, true, `${id} is blocking and must inert the whole app shell`);
    assert.equal(result.regions.workspace.inert, true);
  }

  result.modals["command-palette"]!.value = "true";
  result.modals["settings-modal"]!.value = "false";
  result.setModalInert(false);
  assert.equal(result.regions.shell.inert, false, "closing a blocking dialog must restore the page sidebar");
  assert.equal(result.regions.workspace.inert, true, "the underlying settings page must stay covered");
});

test("top-level pages are named regions and only blocking dialogs trap Tab", async () => {
  const html = await readUi("index.html");
  const app = await readUi("app.js");
  for (const [className, label] of [
    ["workbench-dialog", "workbench-heading"],
    ["schedule-dialog", "schedule-heading"],
    ["settings-dialog", "settings-heading"],
  ]) {
    assert.match(
      html,
      new RegExp(`<section class="${className}" role="region" aria-labelledby="${label}">`),
      `${className} must be a named non-modal region`,
    );
    assert.doesNotMatch(html, new RegExp(`class="${className}"[^>]*aria-modal="true"`), `${className} must not claim to be modal`);
  }
  const trapStart = app.indexOf('document.addEventListener("keydown", (event) => {', app.indexOf("function trapTabKey"));
  const trapEnd = app.indexOf("}, true);", trapStart);
  assert.ok(trapStart >= 0 && trapEnd > trapStart, "the global capture Tab trap must exist");
  const trap = app.slice(trapStart, trapEnd);
  assert.match(trap, /state\.commandPaletteOpen/);
  assert.match(trap, /trapTabKey\(event, document\.querySelector\("\.command-palette__dialog"\)\)/);
  assert.doesNotMatch(trap, /workbench-modal|settings-modal|schedule-modal/);
  const confirmDialog = sliceFunction(app, "confirmDialog");
  assert.match(confirmDialog, /trapTabKey\(event, modal\)/, "blocking confirmations must keep their own Tab trap");
});

test("sidebar destinations dismiss open top-level pages before navigating", async () => {
  const app = await readUi("app.js");
  const newSessionStart = app.indexOf('$("new-session").addEventListener("click"');
  const newSessionLine = app.slice(newSessionStart, app.indexOf("\n", newSessionStart));
  assert.ok(newSessionStart >= 0, "the new-session click handler must exist");
  assert.match(newSessionLine, /closeWorkbench\(\)/, "New request must close the Workbench page");
  assert.match(newSessionLine, /closeSchedules\(\)/, "New request must close the Schedule page");
  assert.match(newSessionLine, /closeSettings\(\)/, "New request must close Settings");

  const sessionListStart = app.indexOf('$("session-list").addEventListener("click"');
  const sessionListLine = app.slice(sessionListStart, app.indexOf("\n", sessionListStart));
  assert.ok(sessionListStart >= 0, "the sidebar session-list click handler must exist");
  assert.match(sessionListLine, /closeWorkbench\(\)/, "choosing a recent session must close the Workbench page");
  assert.match(sessionListLine, /closeSchedules\(\)/, "choosing a recent session must close Schedule");
  assert.match(sessionListLine, /closeSettings\(\)/, "choosing a recent session must close Settings");

  const openSchedules = sliceFunction(app, "openSchedules");
  assert.match(openSchedules, /closeWorkbench\(\)/, "opening Schedule from the sidebar must dismiss Workbench");
  assert.match(openSchedules, /closeSettings\(\)/, "opening Schedule from the sidebar must dismiss Settings");
  const workbenchOpenStart = app.indexOf('$("workbench-open").addEventListener("click"');
  const workbenchOpenLine = app.slice(workbenchOpenStart, app.indexOf("\n", workbenchOpenStart));
  assert.match(workbenchOpenLine, /closeSettings\(\)/);
  assert.match(workbenchOpenLine, /closeSchedules\(\)/);
});

test("New request keeps an accent surface, border and icon in both themes", async () => {
  const css = await readUi("redesign.css");
  const newSessionRule = css.match(/(?:^|\n)\.new-session\s*\{[^}]*\}/g)?.at(-1) ?? "";
  assert.match(newSessionRule, /background:\s*color-mix\([^;]*var\(--qw-accent\)/, "New request must have an accent surface");
  assert.match(newSessionRule, /border:\s*1px solid color-mix\([^;]*var\(--qw-accent\)/, "New request must have an accent border");
  assert.match(newSessionRule, /color:\s*var\(--qw-accent-strong\)/, "New request label must use the accent ink");
  const iconRule = css.match(/(?:^|\n)\.new-session svg\s*\{[^}]*\}/g)?.at(-1) ?? "";
  assert.match(iconRule, /color:\s*var\(--qw-accent\)/, "New request icon must use the accent color");
  const darkRule = css.match(/html\[data-theme="dark"\] \.new-session\s*\{[^}]*\}/g)?.at(-1) ?? "";
  assert.match(darkRule, /background:\s*color-mix\([^;]*var\(--qw-accent\)/, "dark theme must keep the accent surface");
  assert.match(darkRule, /color:\s*var\(--qw-accent-strong\)/, "dark theme must keep the accent ink");
  assert.doesNotMatch(darkRule, /background:\s*transparent/, "dark theme must not flatten New request back to transparent");
});

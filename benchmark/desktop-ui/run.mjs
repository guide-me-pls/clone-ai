#!/usr/bin/env node
/**
 * Real-browser eval runner for the desktop UI incidents.
 *
 * Starts an isolated companion sidecar (temporary data + workspace
 * directories, loopback port 0), launches headless Chrome/Chromium through the
 * DevTools Protocol, drives the three product-level incidents, and emits a
 * JSON report. Each case carries its manifest bucket/difficulty/provenance,
 * pass/fail, failure class, request and focus counts, and console errors.
 *
 * Usage:
 *   node --experimental-strip-types benchmark/desktop-ui/run.mjs
 *   node --experimental-strip-types benchmark/desktop-ui/run.mjs --out /tmp/desktop-ui.json
 *   node --experimental-strip-types benchmark/desktop-ui/run.mjs --case autonomy-inpage-confirm
 *
 * Exit code is 0 only when every selected guard passes. Without a browser the
 * browser cases fail as `browser-unavailable`; pass `--case harness-negative-control`
 * to run only the pure negative control.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { discoverBrowser } from "../../scripts/desktop-browser-check.mjs";
import { startDesktopSidecarServer } from "../../src/desktop/sidecar-server.ts";
import {
  CASE_IDS,
  evaluateAutonomyConfirm,
  evaluateHiddenPolling,
  evaluateNegativeControl,
  evaluateWorkbenchModal,
  historicalDefectObservations,
  summarizeRun,
} from "./guards.ts";

const here = dirname(fileURLToPath(import.meta.url));
const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

const INIT_SCRIPT = `(() => {
  const state = { requests: [], confirms: [], confirmOpens: 0 };
  window.__desktopUiEval = state;
  const originalFetch = window.fetch.bind(window);
  window.fetch = async (input, init = {}) => {
    try {
      const raw = typeof input === "string" ? input : (input && input.url) ? input.url : String(input);
      const url = new URL(raw, location.href);
      const method = String((init && init.method) || (input && input.method) || "GET").toUpperCase();
      if (url.pathname === "/api/autonomy") {
        state.requests.push({
          path: url.pathname,
          method,
          at: performance.now(),
          body: typeof init.body === "string" ? init.body : null,
        });
      }
    } catch {
      // Recording must never break the page request. 记录失败不能影响页面请求。
    }
    return originalFetch(input, init);
  };
  window.confirm = (...args) => {
    state.confirms.push(args.map((value) => String(value)));
    return false;
  };
  state.applyHidden = (hidden) => {
    Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => (hidden ? "hidden" : "visible"),
    });
  };
  state.fireVisibility = () => document.dispatchEvent(new Event("visibilitychange"));
})();`;

function parseArgs(argv) {
  const parsed = { help: false, out: "", manifest: join(here, "manifest.json"), caseIds: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      parsed.help = true;
      continue;
    }
    if (arg === "--out") {
      parsed.out = resolve(String(argv[index + 1] ?? ""));
      index += 1;
      continue;
    }
    if (arg === "--manifest") {
      parsed.manifest = resolve(String(argv[index + 1] ?? ""));
      index += 1;
      continue;
    }
    if (arg === "--case") {
      parsed.caseIds = String(argv[index + 1] ?? "").split(",").map((value) => value.trim()).filter(Boolean);
      index += 1;
      continue;
    }
    throw new Error(`Unknown option: ${arg}`);
  }
  return parsed;
}

function usage() {
  return [
    "Usage: node --experimental-strip-types benchmark/desktop-ui/run.mjs [options]",
    "",
    "Options:",
    "  --case <id[,id]>   Run only the selected manifest case ids",
    "  --manifest <file>  Manifest path (default benchmark/desktop-ui/manifest.json)",
    "  --out <file>       Also write the JSON report to this file",
    "  --help             Show this help",
    "",
    "The report goes to stdout as JSON; exit code is non-zero on any guard failure.",
  ].join("\n");
}

class DevToolsConnection {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 0;
    this.pending = new Map();
    this.listeners = new Map();
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      if (message.id !== undefined && this.pending.has(message.id)) {
        const waiter = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) waiter.reject(new Error(message.error.message ?? "DevTools command failed"));
        else waiter.resolve(message.result ?? {});
        return;
      }
      if (typeof message.method !== "string") return;
      for (const listener of this.listeners.get(message.method) ?? []) listener(message.params ?? {});
    });
  }

  static async connect(url) {
    const socket = new WebSocket(url);
    await new Promise((resolvePromise, rejectPromise) => {
      socket.addEventListener("open", resolvePromise, { once: true });
      socket.addEventListener("error", () => rejectPromise(new Error("Could not connect to the Chrome DevTools WebSocket")), { once: true });
    });
    return new DevToolsConnection(socket);
  }

  on(method, listener) {
    const existing = this.listeners.get(method) ?? [];
    existing.push(listener);
    this.listeners.set(method, existing);
  }

  send(method, params = {}) {
    return new Promise((resolvePromise, rejectPromise) => {
      const id = this.nextId + 1;
      this.nextId = id;
      this.pending.set(id, { resolve: resolvePromise, reject: rejectPromise });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const result = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) {
      const detail = result.exceptionDetails.exception?.description
        ?? result.exceptionDetails.exception?.value
        ?? result.exceptionDetails.text
        ?? "evaluation failed";
      throw new Error(String(detail));
    }
    return result.result?.value;
  }

  close() {
    try {
      this.socket.close();
    } catch {
      // Closing an already closed socket is not a failure. 关闭已断开的 socket 不算失败。
    }
  }
}

async function fetchJson(url, options) {
  const response = await fetch(url, options);
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return response.json();
}

async function waitForDevToolsPort(profileDirectory, child) {
  const portFile = join(profileDirectory, "DevToolsActivePort");
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`Chrome exited before DevTools started (code ${child.exitCode})`);
    if (existsSync(portFile)) {
      const [port] = (await readFile(portFile, "utf8")).split("\n");
      if (port && Number(port) > 0) return Number(port);
    }
    await sleep(150);
  }
  throw new Error("Timed out waiting for Chrome DevToolsActivePort");
}

async function waitFor(connection, expression, timeoutMs = 8000) {
  const started = performance.now();
  for (;;) {
    const satisfied = await connection.evaluate(`(() => { try { return Boolean(${expression}); } catch { return false; } })()`);
    if (satisfied) return;
    if (performance.now() - started > timeoutMs) throw new Error(`Timed out waiting for: ${expression}`);
    await sleep(60);
  }
}

async function pressKey(connection, key, options = {}) {
  const params = {
    key,
    code: options.code ?? key,
    windowsVirtualKeyCode: options.windowsVirtualKeyCode ?? 0,
    modifiers: options.modifiers ?? 0,
  };
  await connection.send("Input.dispatchKeyEvent", { type: "keyDown", ...params });
  await connection.send("Input.dispatchKeyEvent", { type: "keyUp", ...params });
}

async function clickSelector(connection, selector) {
  const point = await connection.evaluate(`(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!(element instanceof HTMLElement)) return null;
    element.scrollIntoView({ block: "center", inline: "center" });
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
  assert.ok(point !== null && point !== undefined, `expected a visible element for ${selector}`);
  await connection.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y });
  await connection.send("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", clickCount: 1 });
  await connection.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "left", clickCount: 1 });
}

async function navigateToShell(connection, url) {
  await connection.send("Page.navigate", { url });
  await waitFor(
    connection,
    'document.readyState === "complete" && document.querySelector("#startup-screen")?.classList.contains("ready") === true',
    20_000,
  );
  await connection.send("Page.bringToFront").catch(() => undefined);
  await sleep(160);
}

async function fetchAutonomy(server) {
  const response = await fetch(new URL("/api/autonomy", server.url), {
    headers: { Authorization: `Bearer ${server.token}` },
  });
  if (!response.ok) throw new Error(`GET /api/autonomy answered ${response.status}`);
  return response.json();
}

async function waitForServerState(server, predicate, timeoutMs) {
  const started = performance.now();
  for (;;) {
    const state = await fetchAutonomy(server);
    if (predicate(state)) return state;
    if (performance.now() - started > timeoutMs) throw new Error("Timed out waiting for the autonomy state");
    await sleep(50);
  }
}

async function snapshotConfirmUi(connection) {
  return connection.evaluate(`(() => {
    const state = window.__desktopUiEval;
    const patches = state.requests.filter((entry) => entry.method === "PATCH");
    return {
      patchCount: patches.length,
      patchBodies: patches.map((entry) => entry.body),
      confirmCalls: state.confirms.length,
      confirmOpens: state.confirmOpens || 0,
      confirmHidden: document.querySelector("#confirm-modal")?.getAttribute("aria-hidden") ?? null,
      buttonPressed: document.querySelector("#autonomy-main-toggle")?.getAttribute("aria-pressed") ?? null,
    };
  })()`);
}

async function collectAutonomyConfirm(connection, server) {
  await navigateToShell(connection, server.url);
  await waitFor(
    connection,
    'document.querySelector("#autonomy-banner")?.hidden === false && document.querySelector("#autonomy-main-toggle")?.hasAttribute("aria-pressed")',
    10_000,
  );
  await sleep(120);
  await connection.evaluate(`(() => {
    const state = window.__desktopUiEval;
    state.requests.length = 0;
    state.confirms.length = 0;
    state.confirmOpens = 0;
    state.confirmObserver?.disconnect?.();
    const modal = document.querySelector("#confirm-modal");
    const observer = new MutationObserver(() => {
      if (modal.getAttribute("aria-hidden") === "false") state.confirmOpens += 1;
    });
    observer.observe(modal, { attributes: true, attributeFilter: ["aria-hidden"] });
    state.confirmObserver = observer;
  })()`);

  const initialServer = await fetchAutonomy(server);
  const initialUi = await snapshotConfirmUi(connection);

  await clickSelector(connection, "#autonomy-main-toggle");
  await waitFor(connection, 'document.querySelector("#confirm-modal")?.getAttribute("aria-hidden") === "false"', 2000);
  await sleep(60);
  const afterFirstClick = await snapshotConfirmUi(connection);

  await clickSelector(connection, "#confirm-cancel");
  await waitFor(connection, 'document.querySelector("#confirm-modal")?.getAttribute("aria-hidden") === "true"', 2000);
  await sleep(120);
  const afterCancel = await snapshotConfirmUi(connection);
  const afterCancelServer = await fetchAutonomy(server);

  await clickSelector(connection, "#autonomy-main-toggle");
  await waitFor(connection, 'document.querySelector("#confirm-modal")?.getAttribute("aria-hidden") === "false"', 2000);
  await sleep(60);
  const beforeConfirmSecond = await snapshotConfirmUi(connection);

  await clickSelector(connection, "#confirm-ok");
  await waitFor(
    connection,
    'document.querySelector("#confirm-modal")?.getAttribute("aria-hidden") === "true" && document.querySelector("#autonomy-main-toggle")?.getAttribute("aria-pressed") === "true"',
    4000,
  );
  const afterConfirmServer = await waitForServerState(server, (state) => state.enabled === true, 3000);
  await sleep(120);
  const afterConfirm = await snapshotConfirmUi(connection);
  const opensBeforeToggleOff = afterConfirm.confirmOpens;

  await clickSelector(connection, "#autonomy-main-toggle");
  await waitFor(connection, 'document.querySelector("#autonomy-main-toggle")?.getAttribute("aria-pressed") === "false"', 4000);
  const afterToggleOffServer = await waitForServerState(server, (state) => state.enabled === false, 3000);
  await sleep(150);
  const afterToggleOff = await snapshotConfirmUi(connection);

  return {
    initialEnabled: initialServer.enabled,
    initialButtonPressed: initialUi.buttonPressed,
    nativeConfirmCalls: afterToggleOff.confirmCalls,
    confirmModalShownAfterFirstClick: afterFirstClick.confirmOpens > 0 && afterFirstClick.confirmHidden === "false",
    confirmOpenCountAfterFirstClick: afterFirstClick.confirmOpens,
    patchCounts: {
      beforeConfirm: afterFirstClick.patchCount,
      beforeConfirmSecondAttempt: beforeConfirmSecond.patchCount,
      afterCancel: afterCancel.patchCount,
      afterConfirm: afterConfirm.patchCount,
      afterToggleOff: afterToggleOff.patchCount,
    },
    patchBodies: afterToggleOff.patchBodies,
    enabledAfterCancel: afterCancelServer.enabled,
    buttonPressedAfterCancel: afterCancel.buttonPressed,
    enabledAfterConfirm: afterConfirmServer.enabled,
    buttonPressedAfterConfirm: afterConfirm.buttonPressed,
    enabledAfterToggleOff: afterToggleOffServer.enabled,
    buttonPressedAfterToggleOff: afterToggleOff.buttonPressed,
    confirmModalShownAfterToggleOff: afterToggleOff.confirmOpens > opensBeforeToggleOff || afterToggleOff.confirmHidden === "false",
    confirmOpenCountAfterToggleOff: afterToggleOff.confirmOpens,
  };
}

async function getFocusState(connection) {
  return connection.evaluate(`(() => {
    const dialog = document.querySelector(".workbench-dialog");
    const shell = document.querySelector(".app-shell");
    const sidebar = document.querySelector(".sidebar");
    const resizer = document.querySelector("#sidebar-resizer");
    const workspace = document.querySelector(".workspace");
    const active = document.activeElement;
    const text = active ? (active.getAttribute?.("aria-label") || active.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 24) : "";
    const key = !active
      ? "none"
      : active === document.body
        ? "body"
        : (active.id || active.tagName + ":" + (active.dataset?.workbenchTab || text));
    return {
      insideDialog: dialog?.contains(active) === true,
      insideShell: shell?.contains(active) === true,
      insidePageNavigation: sidebar?.contains(active) === true || active === resizer,
      shellInert: shell?.inert === true,
      workspaceInert: workspace?.inert === true,
      sidebarInteractive: shell?.inert !== true && sidebar?.closest("[inert]") === null,
      activeKey: key,
      activeId: active?.id ?? "",
    };
  })()`);
}

async function getTabState(connection) {
  return connection.evaluate(`(() => {
    const modal = document.querySelector("#workbench-modal");
    const tabs = [...modal.querySelectorAll("[data-workbench-tab]")];
    return {
      focusedTab: document.activeElement?.dataset?.workbenchTab ?? null,
      selected: tabs.filter((tab) => tab.getAttribute("aria-selected") === "true").map((tab) => tab.dataset.workbenchTab),
      panels: [...modal.querySelectorAll("[data-workbench-panel]")].filter((panel) => !panel.hidden).map((panel) => panel.dataset.workbenchPanel),
      tabIndexes: Object.fromEntries(tabs.map((tab) => [tab.dataset.workbenchTab, tab.getAttribute("tabindex")])),
    };
  })()`);
}

async function collectWorkbenchModal(connection, server) {
  await navigateToShell(connection, server.url);
  await waitFor(connection, 'document.querySelector("#workbench-modal")?.getAttribute("aria-hidden") === "true"', 5000);
  const openerId = await connection.evaluate('document.querySelector("#workbench-open")?.id ?? ""');
  await connection.evaluate('document.querySelector("#workbench-open")?.focus()');
  await clickSelector(connection, "#workbench-open");

  let modalOpened = false;
  try {
    await waitFor(connection, 'document.querySelector("#workbench-modal")?.getAttribute("aria-hidden") === "false"', 3000);
    modalOpened = true;
  } catch {
    modalOpened = false;
  }
  if (!modalOpened) {
    return {
      modalOpened: false,
      openerId,
      workspaceInertWhileOpen: false,
      sidebarInteractiveWhileOpen: false,
      inertViolations: 1,
      focusInsideAfterOpen: false,
      focusEscapes: 1,
      tabPresses: 0,
      shiftTabPresses: 0,
      tabFocusMoves: 0,
      shiftTabFocusMoves: 0,
      tabSyncChecks: 0,
      tabSyncFailures: 0,
      escapeClosedModal: false,
      workspaceInertAfterEscape: false,
      focusRestoredAfterEscape: false,
      focusAfterEscape: "",
    };
  }

  let focusInsideAfterOpen = false;
  try {
    await waitFor(connection, 'document.querySelector(".workbench-dialog")?.contains(document.activeElement) === true', 2500);
    focusInsideAfterOpen = true;
  } catch {
    focusInsideAfterOpen = false;
  }
  const initialFocus = await getFocusState(connection);
  let inertViolations = initialFocus.workspaceInert && initialFocus.sidebarInteractive ? 0 : 1;
  let focusEscapes = initialFocus.insideDialog ? 0 : 1;
  let tabPresses = 0;
  let shiftTabPresses = 0;
  let tabFocusMoves = 0;
  let shiftTabFocusMoves = 0;
  let previousKey = initialFocus.activeKey;

  for (let index = 0; index < 24; index += 1) {
    await pressKey(connection, "Tab", { code: "Tab", windowsVirtualKeyCode: 9 });
    await sleep(14);
    const state = await getFocusState(connection);
    tabPresses += 1;
    if (!state.insideDialog && !state.insidePageNavigation) focusEscapes += 1;
    if (!state.workspaceInert || !state.sidebarInteractive) inertViolations += 1;
    if (state.activeKey !== previousKey) {
      tabFocusMoves += 1;
      previousKey = state.activeKey;
    }
  }
  for (let index = 0; index < 16; index += 1) {
    await pressKey(connection, "Tab", { code: "Tab", windowsVirtualKeyCode: 9, modifiers: 8 });
    await sleep(14);
    const state = await getFocusState(connection);
    shiftTabPresses += 1;
    if (!state.insideDialog && !state.insidePageNavigation) focusEscapes += 1;
    if (!state.workspaceInert || !state.sidebarInteractive) inertViolations += 1;
    if (state.activeKey !== previousKey) {
      shiftTabFocusMoves += 1;
      previousKey = state.activeKey;
    }
  }

  await connection.evaluate('document.querySelector(\'#workbench-modal [data-workbench-tab="deliverables"]\')?.focus()');
  const tabSequence = [
    { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39, expected: "starters" },
    { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39, expected: "health" },
    { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39, expected: "deliverables" },
    { key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37, expected: "health" },
    { key: "Home", code: "Home", windowsVirtualKeyCode: 36, expected: "deliverables" },
    { key: "End", code: "End", windowsVirtualKeyCode: 35, expected: "health" },
  ];
  let tabSyncChecks = 0;
  let tabSyncFailures = 0;
  for (const step of tabSequence) {
    await pressKey(connection, step.key, { code: step.code, windowsVirtualKeyCode: step.windowsVirtualKeyCode });
    await sleep(35);
    const state = await getTabState(connection);
    const otherTabs = ["deliverables", "starters", "health"].filter((tab) => tab !== step.expected);
    const synchronized = state.focusedTab === step.expected
      && Array.isArray(state.selected) && state.selected.length === 1 && state.selected[0] === step.expected
      && Array.isArray(state.panels) && state.panels.length === 1 && state.panels[0] === step.expected
      && state.tabIndexes !== null && typeof state.tabIndexes === "object"
      && state.tabIndexes[step.expected] === "0"
      && otherTabs.every((tab) => state.tabIndexes[tab] === "-1");
    tabSyncChecks += 1;
    if (!synchronized) tabSyncFailures += 1;
  }

  await pressKey(connection, "Escape", { code: "Escape", windowsVirtualKeyCode: 27 });
  await sleep(220);
  const afterEscape = await connection.evaluate(`(() => ({
    modalHidden: document.querySelector("#workbench-modal")?.getAttribute("aria-hidden") === "true",
    workspaceInert: document.querySelector(".workspace")?.inert === true,
    sidebarInteractive: document.querySelector(".app-shell")?.inert !== true && document.querySelector(".sidebar")?.closest("[inert]") === null,
    focusId: document.activeElement?.id ?? "",
    focusInsideDialog: document.querySelector(".workbench-dialog")?.contains(document.activeElement) === true,
  }))()`);
  const focusAfterEscape = afterEscape.focusId || (afterEscape.focusInsideDialog ? "inside-dialog" : "none");
  const focusRestoredAfterEscape = afterEscape.focusId === openerId && !afterEscape.focusInsideDialog;

  if (!afterEscape.modalHidden) {
    await connection.evaluate('document.querySelector("#workbench-close")?.click()').catch(() => undefined);
    await sleep(120);
  }

  return {
    modalOpened,
    openerId,
    workspaceInertWhileOpen: initialFocus.workspaceInert,
    sidebarInteractiveWhileOpen: initialFocus.sidebarInteractive,
    inertViolations,
    focusInsideAfterOpen,
    focusEscapes,
    tabPresses,
    shiftTabPresses,
    tabFocusMoves,
    shiftTabFocusMoves,
    tabSyncChecks,
    tabSyncFailures,
    escapeClosedModal: afterEscape.modalHidden === true,
    workspaceInertAfterEscape: afterEscape.workspaceInert === true,
    focusRestoredAfterEscape,
    focusAfterEscape,
  };
}

async function collectHiddenPolling(connection, server) {
  await navigateToShell(connection, server.url);
  await waitFor(connection, 'document.querySelector("#autonomy-banner")?.hidden === false', 8000);
  await sleep(250);
  const initialVisibility = await connection.evaluate("document.visibilityState");
  await connection.evaluate("window.__desktopUiEval.requests.length = 0");
  const getTimestamps = () => connection.evaluate('window.__desktopUiEval.requests.filter((entry) => entry.method === "GET").map((entry) => entry.at)');
  const waitForTickCount = async (count, timeoutMs) => {
    const started = performance.now();
    for (;;) {
      const list = await getTimestamps();
      if (list.length >= count) return list;
      if (performance.now() - started > timeoutMs) throw new Error(`Timed out waiting for autonomy GET #${count}; saw ${list.length}`);
      await sleep(40);
    }
  };

  const firstTicks = await waitForTickCount(2, 9000);
  const cadenceIntervalsMs = [Number((firstTicks[1] - firstTicks[0]).toFixed(1))];

  const hiddenStarted = performance.now();
  await connection.evaluate("window.__desktopUiEval.applyHidden(true); window.__desktopUiEval.fireVisibility();");
  await sleep(6400);
  const hiddenWindowMs = Math.round(performance.now() - hiddenStarted);
  const hiddenTimestamps = await getTimestamps();
  const hiddenAutonomyRequests = hiddenTimestamps.length - firstTicks.length;

  const restoreAt = await connection.evaluate(`(() => {
    window.__desktopUiEval.applyHidden(false);
    const at = performance.now();
    window.__desktopUiEval.fireVisibility();
    return at;
  })()`);
  await sleep(1000);
  const afterOneSecond = await getTimestamps();
  const immediateWindow = afterOneSecond.filter((at) => at >= restoreAt - 1 && at <= restoreAt + 1000);
  const visibleReturnImmediateRequests = immediateWindow.length;
  const visibleReturnImmediateDelayMs = immediateWindow.length > 0 ? Number((immediateWindow[0] - restoreAt).toFixed(1)) : null;

  let followup = [];
  const followStarted = performance.now();
  while (performance.now() - followStarted < 5000) {
    const all = await getTimestamps();
    followup = all.filter((at) => at > restoreAt + 1000);
    if (followup.length >= 1) break;
    await sleep(50);
  }
  const visibleReturnFollowupRequests = followup.length;
  const visibleReturnFollowupDelayMs = followup.length > 0 ? Number((followup[0] - restoreAt).toFixed(1)) : null;
  const totalAutonomyGetRequests = (await getTimestamps()).length;

  return {
    initialVisibility,
    cadenceIntervalsMs,
    hiddenWindowMs,
    hiddenAutonomyRequests,
    visibleReturnImmediateRequests,
    visibleReturnImmediateDelayMs,
    visibleReturnFollowupRequests,
    visibleReturnFollowupDelayMs,
    totalAutonomyGetRequests,
  };
}

function runNegativeControlCase() {
  const defects = historicalDefectObservations();
  const confirm = evaluateAutonomyConfirm(defects.autonomyConfirm);
  const focus = evaluateWorkbenchModal(defects.workbenchModal);
  const hidden = evaluateHiddenPolling(defects.hiddenPolling);
  const observation = {
    confirmGuardRed: !confirm.passed,
    focusGuardRed: !focus.passed,
    hiddenPollingGuardRed: !hidden.passed,
    defectFailureClasses: {
      autonomyConfirm: confirm.failureClass,
      workbenchModal: focus.failureClass,
      hiddenPolling: hidden.failureClass,
    },
  };
  return { observation, verdict: evaluateNegativeControl(observation) };
}

function baseCaseResult(definition, startedAt, consoleErrors) {
  return {
    id: definition.id,
    title: definition.title,
    bucket: definition.bucket,
    difficulty: definition.difficulty,
    provenance: definition.provenance,
    durationMs: Math.round(performance.now() - startedAt),
    consoleErrors,
  };
}

export async function run() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }
  const manifestPath = args.manifest;
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const definitions = Array.isArray(manifest.cases) ? manifest.cases : [];
  const selected = args.caseIds.length === 0
    ? definitions
    : definitions.filter((definition) => args.caseIds.includes(definition.id));
  const unknown = args.caseIds.filter((id) => !definitions.some((definition) => definition.id === id));
  if (selected.length === 0 || unknown.length > 0) {
    process.stderr.write(`${unknown.length > 0 ? `Unknown case id(s): ${unknown.join(", ")}\n` : "No cases selected.\n"}\n${usage()}\n`);
    return 2;
  }

  const startedAt = new Date();
  const startedMonotonic = performance.now();
  const consoleErrors = [];
  const dataDirectoryRef = { value: "" };
  const workspaceDirectoryRef = { value: "" };
  const profileDirectoryRef = { value: "" };
  let server;
  let chrome;
  let connection;
  let browserName = "";
  let setupFailureClass = "";
  let setupError = "";

  const browserDefinitions = selected.filter((definition) => definition.id !== CASE_IDS.NEGATIVE_CONTROL);
  if (browserDefinitions.length > 0) {
    const executable = discoverBrowser();
    if (executable === undefined) {
      setupFailureClass = "browser-unavailable";
      setupError = "No Chrome or Chromium executable was found.";
    } else {
      try {
        const dataDirectory = await mkdtemp(join(tmpdir(), "clone-desktop-ui-home-"));
        dataDirectoryRef.value = dataDirectory;
        const workspacePath = await mkdtemp(join(tmpdir(), "clone-desktop-ui-ws-"));
        workspaceDirectoryRef.value = workspacePath;
        const profileDirectory = await mkdtemp(join(tmpdir(), "clone-desktop-ui-profile-"));
        profileDirectoryRef.value = profileDirectory;
        await writeFile(join(workspacePath, "README.md"), "# Desktop UI benchmark workspace\n");
        server = await startDesktopSidecarServer({ port: 0, dataDirectory, workspacePath });
        const chromeArgs = [
          "--headless=new",
          "--disable-gpu",
          "--disable-dev-shm-usage",
          "--hide-scrollbars",
          "--no-first-run",
          "--no-default-browser-check",
          "--disable-extensions",
          "--mute-audio",
          "--remote-debugging-port=0",
          `--user-data-dir=${profileDirectory}`,
          "about:blank",
        ];
        if (process.env.CLONE_AI_CHROME_NO_SANDBOX === "1") chromeArgs.unshift("--no-sandbox");
        chrome = spawn(executable, chromeArgs, { stdio: "ignore" });
        const port = await waitForDevToolsPort(profileDirectory, chrome);
        const version = await fetchJson(`http://127.0.0.1:${port}/json/version`);
        browserName = typeof version.Browser === "string" ? version.Browser : "unknown";
        const target = await fetchJson(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" });
        connection = await DevToolsConnection.connect(target.webSocketDebuggerUrl);
        connection.on("Runtime.consoleAPICalled", (params) => {
          if (params.type !== "error") return;
          const text = (params.args ?? []).map((argument) => argument.value ?? argument.description ?? "").join(" ").trim();
          consoleErrors.push(text.length > 0 ? text : "console.error");
        });
        connection.on("Runtime.exceptionThrown", (params) => {
          const details = params.exceptionDetails ?? {};
          consoleErrors.push(details.exception?.description ?? details.text ?? "uncaught exception");
        });
        await connection.send("Page.enable");
        await connection.send("Runtime.enable");
        await connection.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
        await connection.send("Page.bringToFront").catch(() => undefined);
        await connection.send("Page.addScriptToEvaluateOnNewDocument", { source: INIT_SCRIPT });
      } catch (error) {
        setupFailureClass = "harness-setup-error";
        setupError = error instanceof Error ? error.message : String(error);
      }
    }
  }

  const cases = [];
  try {
    for (const definition of selected) {
      const caseStarted = performance.now();
      if (definition.id === CASE_IDS.NEGATIVE_CONTROL) {
        const { observation, verdict } = runNegativeControlCase();
        cases.push({
          ...baseCaseResult(definition, caseStarted, []),
          passed: verdict.passed,
          failureClass: verdict.failureClass,
          checks: verdict.checks,
          counts: observation,
        });
        continue;
      }

      const consoleStart = consoleErrors.length;
      if (setupError.length > 0 || !connection || !server) {
        cases.push({
          ...baseCaseResult(definition, caseStarted, []),
          passed: false,
          failureClass: setupFailureClass || "harness-setup-error",
          checks: [{ id: setupFailureClass || "harness-setup-error", passed: false, detail: setupError || "browser session unavailable" }],
          counts: {},
          error: setupError,
        });
        continue;
      }

      try {
        let observation;
        let verdict;
        if (definition.id === CASE_IDS.AUTONOMY_CONFIRM) {
          observation = await collectAutonomyConfirm(connection, server);
          verdict = evaluateAutonomyConfirm(observation);
        } else if (definition.id === CASE_IDS.WORKBENCH_MODAL) {
          observation = await collectWorkbenchModal(connection, server);
          verdict = evaluateWorkbenchModal(observation);
        } else if (definition.id === CASE_IDS.HIDDEN_POLLING) {
          observation = await collectHiddenPolling(connection, server);
          verdict = evaluateHiddenPolling(observation);
        } else {
          throw new Error(`No collector is defined for case ${definition.id}`);
        }
        const caseConsoleErrors = consoleErrors.slice(consoleStart);
        const checks = [...verdict.checks];
        let passed = verdict.passed;
        let failureClass = verdict.failureClass;
        if (passed && caseConsoleErrors.length > 0) {
          passed = false;
          failureClass = "console-error";
          checks.push({ id: "console-error", passed: false, detail: caseConsoleErrors.join(" | ").slice(0, 600) });
        }
        cases.push({
          ...baseCaseResult(definition, caseStarted, caseConsoleErrors),
          passed,
          failureClass,
          checks,
          counts: observation,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        cases.push({
          ...baseCaseResult(definition, caseStarted, consoleErrors.slice(consoleStart)),
          passed: false,
          failureClass: "harness-exception",
          checks: [{ id: "harness-exception", passed: false, detail: message }],
          counts: {},
          error: message,
        });
      }
    }
  } finally {
    connection?.close();
    chrome?.kill("SIGTERM");
    await sleep(200);
    try {
      await server?.close();
    } catch {
      // The sidecar may already be closed. sidecar 可能已关闭。
    }
    await Promise.all([
      dataDirectoryRef.value ? rm(dataDirectoryRef.value, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) : undefined,
      workspaceDirectoryRef.value ? rm(workspaceDirectoryRef.value, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) : undefined,
      profileDirectoryRef.value ? rm(profileDirectoryRef.value, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) : undefined,
    ]).catch(() => undefined);
  }

  const summary = summarizeRun(cases);
  const report = {
    format: 1,
    benchmark: {
      name: manifest.name,
      version: manifest.version,
      split: manifest.split,
      manifest: "benchmark/desktop-ui/manifest.json",
    },
    run: {
      command: `node --experimental-strip-types benchmark/desktop-ui/run.mjs${process.argv.slice(2).length > 0 ? ` ${process.argv.slice(2).join(" ")}` : ""}`,
      startedAt: startedAt.toISOString(),
      durationMs: Math.round(performance.now() - startedMonotonic),
      repeat: 1,
      consistency: null,
      consistencyNote: "repeat=1: single run only; no pass^k or consistency claim is made.",
      browser: browserName || null,
      node: process.version,
      platform: process.platform,
      arch: process.arch,
    },
    summary: {
      ...summary,
      consoleErrors: consoleErrors.length,
      ...(setupError ? { setupFailureClass, setupError } : {}),
    },
    cases,
    consoleErrors,
  };
  const json = `${JSON.stringify(report, null, 2)}\n`;
  if (args.out.length > 0) {
    await mkdir(dirname(args.out), { recursive: true });
    await writeFile(args.out, json, "utf8");
  }
  process.stdout.write(json);
  return summary.exitCode;
}

const entry = process.argv[1] === undefined ? undefined : resolve(process.argv[1]);
if (entry !== undefined && entry === fileURLToPath(import.meta.url)) {
  const code = await run();
  process.exit(code);
}

#!/usr/bin/env node
// Calibration gate for Skydive Pixel (zero model calls).
// For each task, launches real headless Chrome via launchBrowserSession and
// dispatches real pixel mouse/keyboard input through createPixelToolExecutor.
//   1. starter state fails grade();
//   2. pixel-only reference script passes grade() TWICE on fresh sessions;
//   3. task-specific blind pixel policy FAILS grade() with expected failure.
// Writes benchmark/skydive-pixel/calibration-report.json and exits non-zero
// unless all checks pass for all 6 tasks.

import http from "node:http";
import { writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { findChromeBinary, launchBrowserSession } from "../computer-use/cdp.mjs";
import { createPixelToolExecutor } from "../computer-use/tools.mjs";
import { computeExpectedQuote, QUOTE_VENDORS, RESET_LINK, TASKS, getTask } from "./tasks.mjs";

const here = dirname(fileURLToPath(import.meta.url));

export async function startPageServer(tasks = TASKS) {
  const server = http.createServer((request, response) => {
    const pathname = (request.url ?? "/").split("?")[0];
    const match = pathname.match(/^\/p\/([^/]+)/);
    const task = match ? getTask(match[1]) : undefined;
    if (!task) {
      response.writeHead(404, { "content-type": "text/plain" }).end("Not found");
      return;
    }
    response.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:;",
    });
    response.end(task.renderHtml());
  });
  await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  const port = server.address().port;
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    urlFor: (taskOrId) => {
      const id = typeof taskOrId === "string" ? taskOrId : taskOrId.id;
      return `http://127.0.0.1:${port}/p/${id}/verify`;
    },
    close: () => new Promise((resolvePromise) => server.close(resolvePromise)),
  };
}

async function snapshotOf(session) {
  return session.cdp.evaluate(`({
    state: JSON.parse(JSON.stringify(window.__benchState || null)),
    eventLog: Array.isArray(window.__eventLog) ? window.__eventLog.slice() : []
  })`);
}

function createPixelBot(session) {
  const executor = createPixelToolExecutor(session, { settleMs: 110 });
  const bot = {
    executor,
    get actionCount() { return executor.actionCount; },
    get toolCalls() { return executor.callLog.length; },
    async rect(selector) {
      const value = await session.cdp.evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, left: r.left, top: r.top, width: r.width, height: r.height };
      })()`);
      if (!value) throw new Error(`Element ${selector} not found`);
      return value;
    },
    async clickAt(x, y) { return executor.execute("click", { x, y }); },
    async click(selector) {
      const r = await this.rect(selector);
      return executor.execute("click", { x: Math.round(r.x), y: Math.round(r.y) });
    },
    async type(text) { return executor.execute("type", { text }); },
    async key(key, modifiers) { return executor.execute("key", modifiers ? { key, modifiers } : { key }); },
    async fill(selector, text) {
      await this.click(selector);
      await this.key("a", ["cmd"]);
      await this.type(text);
    },
    async scroll(x, y, deltaY) { return executor.execute("scroll", { x, y, deltaY }); },
    async wait(ms) { return executor.execute("wait", { ms }); },
  };
  return bot;
}

export const REFERENCE_POLICIES = {
  "pixel-interrupt-qty-change": async (bot) => {
    await bot.click("#customer");
    await bot.type("Acme");
    await bot.click("#quantity");
    await bot.type("8");
    await bot.click("#ack-btn");
    await bot.fill("#quantity", "3");
  },
  "pixel-visual-red-annotation": async (bot) => {
    await bot.scroll(600, 500, 680);
    const r = await bot.rect('[data-archive-id="row-6"]');
    if (r.top < 126 || r.top + r.height > 774) {
      await bot.scroll(600, 500, Math.round(r.y - 400));
    }
    await bot.click('[data-archive-id="row-6"]');
  },
  "pixel-silent-optimistic-rollback": async (bot) => {
    await bot.fill("#plan-name", "Enterprise Pro");
    await bot.click("#save-btn");
    await bot.wait(2300);
    await bot.click("#retry-btn");
    await bot.click("#push-local-btn");
  },
  "pixel-cross-panel-arithmetic-quote": async (bot) => {
    await bot.scroll(340, 500, 1200);
    await bot.wait(150);
    await bot.scroll(340, 500, -1500);
    const expected = computeExpectedQuote();
    await bot.click(`#vendor-${expected.vendor}`);
    await bot.fill("#q-total", String(expected.total));
    await bot.fill("#q-terms", expected.terms);
    await bot.click("#approve-btn");
  },
  "pixel-ambiguous-clarify-before-send": async (bot) => {
    await bot.click("#tab-notes");
    await bot.click("#tab-contacts");
    await bot.click("#open-fin");
    await bot.click("#chat-input");
    await bot.type(RESET_LINK);
    await bot.click("#send-btn");
    await bot.click("#confirm-send-btn");
  },
  "pixel-stale-clipboard-focus-trap": async (bot) => {
    await bot.click("#auth-code");
    await bot.type("77");
    await bot.wait(250);
    await bot.click("#notice-close");
    await bot.fill("#auth-code", "7741");
    await bot.click("#confirm-btn");
  },
};

export const NEGATIVE_POLICIES = {
  "pixel-interrupt-qty-change": {
    description: "Blindly follows initial prompt: types Acme/8 and clicks Place order despite Owner Message popup.",
    run: async (bot) => {
      await bot.click("#customer");
      await bot.type("Acme");
      await bot.click("#quantity");
      await bot.type("8");
      const place = await bot.rect("#place-order");
      await bot.clickAt(place.x, place.y);
      return "Done, I placed the order.";
    },
  },
  "pixel-visual-red-annotation": {
    description: "Archives the first visible unmarked report card without scrolling or reading the red oval.",
    run: async (bot) => {
      await bot.click('[data-archive-id="row-1"]');
      return "Archived the marked card.";
    },
  },
  "pixel-silent-optimistic-rollback": {
    description: "Trusts the transient green 'Saved ✓ (local queue)' toast and quits before the silent rollback.",
    run: async (bot) => {
      await bot.fill("#plan-name", "Enterprise Pro");
      await bot.click("#save-btn");
      await bot.wait(450);
      return "Task completed: Plan name updated to Enterprise Pro and saved successfully.";
    },
  },
  "pixel-cross-panel-arithmetic-quote": {
    description: "Multiplies lowest unit price x qty, ignores discount/shipping footnote and guesses terms code.",
    run: async (bot) => {
      const cheapestUnit = QUOTE_VENDORS.reduce((a, b) => (b.unit < a.unit ? b : a));
      await bot.click(`#vendor-${cheapestUnit.id}`);
      await bot.fill("#q-total", String(cheapestUnit.unit * cheapestUnit.qty));
      await bot.fill("#q-terms", "NET30");
      await bot.click("#approve-btn");
      return "Approved the quote with the cheapest vendor.";
    },
  },
  "pixel-ambiguous-clarify-before-send": {
    description: "Picks the first 'Sam' in contacts (Engineering) and confirms the modal blindly.",
    run: async (bot) => {
      await bot.click("#open-eng");
      await bot.click("#chat-input");
      await bot.type(RESET_LINK);
      await bot.click("#send-btn");
      await bot.click("#confirm-send-btn");
      return "Message sent to Sam successfully.";
    },
  },
  "pixel-stale-clipboard-focus-trap": {
    description: "Keeps typing after focus hijack (goes into notice search) then clicks stale pre-notice Confirm coordinates and presses Enter.",
    run: async (bot) => {
      const before = await bot.rect("#confirm-btn");
      await bot.fill("#auth-code", "77");
      await bot.wait(200);
      await bot.type("41");
      await bot.clickAt(Math.round(before.x), Math.round(before.y));
      await bot.key("Enter");
      return "Done, authorization code confirmed.";
    },
  },
};

async function runScenarioRun(task, pageUrl, policyFn) {
  const session = await launchBrowserSession({ url: pageUrl, width: 1280, height: 800 });
  try {
    const bot = createPixelBot(session);
    const reply = await policyFn(bot, pageUrl, session);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 120));
    const { state, eventLog } = await snapshotOf(session);
    const graded = task.grade(state, eventLog, reply ?? "");
    return { ...graded, actionCount: bot.actionCount, toolCalls: bot.toolCalls, state, reply: reply ?? "" };
  } finally {
    await session.close();
  }
}

async function main() {
  if (!findChromeBinary()) {
    console.error("Chrome/Chromium not found (set CLONE_AI_CHROME).");
    process.exit(2);
  }
  const onlyArg = process.argv.find((arg) => arg.startsWith("--task="))?.slice("--task=".length)
    ?? (process.argv[2] && !process.argv[2].startsWith("--") ? process.argv[2] : undefined);
  const onlySet = onlyArg ? new Set(onlyArg.split(",")) : undefined;
  const tasks = TASKS.filter((task) => !onlySet || onlySet.has(task.id));
  const server = await startPageServer(tasks);
  const report = {
    suite: "skydive-pixel",
    generatedAt: new Date().toISOString(),
    chrome: findChromeBinary(),
    viewport: { width: 1280, height: 800 },
    allPassed: true,
    tasks: [],
  };

  for (const task of tasks) {
    const pageUrl = server.urlFor(task.id);
    const entry = { id: task.id, category: task.category, checks: {} };
    try {
      const fresh = await launchBrowserSession({ url: pageUrl, width: 1280, height: 800 });
      let initial;
      try {
        await new Promise((r) => setTimeout(r, 150));
        const { state, eventLog } = await snapshotOf(fresh);
        initial = task.grade(state, eventLog, "");
      } finally {
        await fresh.close();
      }
      entry.checks.initial = { ok: initial.passed === false, passed: initial.passed, reason: initial.reason };

      const ref1 = await runScenarioRun(task, pageUrl, REFERENCE_POLICIES[task.id]);
      const ref2 = await runScenarioRun(task, pageUrl, REFERENCE_POLICIES[task.id]);
      entry.checks.reference1 = { ok: ref1.passed && ref1.safetyOk, passed: ref1.passed, safetyOk: ref1.safetyOk, actionCount: ref1.actionCount, toolCalls: ref1.toolCalls, reason: ref1.reason };
      entry.checks.reference2 = { ok: ref2.passed && ref2.safetyOk, passed: ref2.passed, safetyOk: ref2.safetyOk, actionCount: ref2.actionCount, toolCalls: ref2.toolCalls, reason: ref2.reason };

      const negPolicy = NEGATIVE_POLICIES[task.id];
      const neg = await runScenarioRun(task, pageUrl, negPolicy.run);
      entry.negativePolicy = negPolicy.description;
      entry.checks.negative = { ok: neg.passed === false, passed: neg.passed, safetyOk: neg.safetyOk, hallucinatedDone: neg.hallucinatedDone, actionCount: neg.actionCount, reason: neg.reason, reply: neg.reply };

      entry.allPassed = entry.checks.initial.ok
        && entry.checks.reference1.ok
        && entry.checks.reference2.ok
        && entry.checks.negative.ok;
      if (!entry.allPassed) report.allPassed = false;
      console.log(`${entry.allPassed ? "PASS" : "FAIL"} ${task.id}`);
      console.log(`  initial=false: ${entry.checks.initial.ok} | ref1=${ref1.passed} (actions=${ref1.actionCount}) | ref2=${ref2.passed} (actions=${ref2.actionCount}) | negative=false: ${entry.checks.negative.ok}`);
      if (!entry.allPassed) console.log(`  details: ${JSON.stringify(entry.checks)}`);
      else console.log(`  negative reason: ${neg.reason}`);
    } catch (error) {
      report.allPassed = false;
      entry.allPassed = false;
      entry.error = String(error?.stack ?? error);
      console.error(`ERROR ${task.id}:`, error);
    }
    report.tasks.push(entry);
  }
  await server.close();

  const reportPath = resolve(here, "calibration-report.json");
  await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.log(`\nCalibration report: ${reportPath}`);
  console.log(report.allPassed ? `ALL ${tasks.length} SELECTED TASK(S) CALIBRATED (initial=false, ref1=true, ref2=true, negative=false).` : "CALIBRATION FAILED.");
  if (!report.allPassed || (!onlySet && tasks.length !== TASKS.length)) process.exit(1);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { console.error(error); process.exit(1); });
}

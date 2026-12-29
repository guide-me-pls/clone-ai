// Long-horizon multi-app computer-use holdout (issue #89).
// Reference solutions drive ONLY public pixel tools via runReferenceStep.
import { TASKS_A, HTML_A } from "./tasks-a.mjs";
import { TASKS_B, HTML_B } from "./tasks-b.mjs";

const ALL_HTML = { ...HTML_A, ...HTML_B };
const LONG_EVAL_LABELS = {
  "long-erp-release-close": { bucket: "boundary", difficulty: "L5" },
  "long-vendor-onboarding-format": { bucket: "boundary", difficulty: "L5" },
  "long-incident-runbook-tickets": { bucket: "positive", difficulty: "L5" },
  "long-budget-calendar-slider-lock": { bucket: "boundary", difficulty: "L5" },
  "long-sheet-ide-config-revert": { bucket: "boundary", difficulty: "L5" },
  "long-kanban-access-matrix": { bucket: "positive", difficulty: "L5" },
  "long-logistics-slider-lazy-modal": { bucket: "positive", difficulty: "L5" },
  "long-qa-retries-reorder-signoff": { bucket: "positive", difficulty: "L5" },
};
export const LONG_CASES = [...TASKS_A, ...TASKS_B].map((item) => ({
  ...item,
  ...LONG_EVAL_LABELS[item.id],
  html: ALL_HTML[item.id],
}));

export const REFERENCES = Object.fromEntries(LONG_CASES.map((item) => [item.id, item.reference]));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function rectOf(cdp, expr) {
  return cdp.evaluate(`(() => {
    const el = ${expr};
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
  })()`);
}

async function ensureInViewport(cdp, executor, expr) {
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const r = await cdp.evaluate(`(() => {
      const el = ${expr};
      if (!el) return null;
      const box = el.getBoundingClientRect();
      if (box.width === 0 || box.height === 0) return { width: 0 };
      let container = null;
      let p = el.parentElement;
      while (p) {
        const st = getComputedStyle(p);
        if ((st.overflowY === 'auto' || st.overflowY === 'scroll') && p.scrollHeight > p.clientHeight + 4) { container = p; break; }
        p = p.parentElement;
      }
      const cr = container ? container.getBoundingClientRect() : { top: 0, bottom: window.innerHeight };
      const topLim = Math.max(cr.top, 2);
      const botLim = Math.min(cr.bottom, window.innerHeight - 4);
      return { x: box.left + box.width / 2, y: box.top + box.height / 2, top: box.top, bottom: box.bottom, cx: cr.left + cr.width / 2, cy: (topLim + botLim) / 2, ok: box.top >= topLim + 2 && box.bottom <= botLim - 2, delta: (box.top + box.height / 2) - (topLim + botLim) / 2 };
    })()`);
    if (!r || r.width === 0) throw new Error("Reference target not rendered for: " + expr);
    if (r.ok) return r;
    const dir = r.bottom > r.cy ? 1 : -1;
    await executor.execute("scroll", { x: r.cx, y: r.cy, deltaY: dir * Math.max(180, Math.min(520, Math.abs(r.delta))) });
    await sleep(150);
  }
  throw new Error("Could not bring target into viewport via pixel scroll: " + expr);
}

async function pointAndClick(cdp, executor, expr, extraArgs = {}) {
  const p = await ensureInViewport(cdp, executor, expr);
  return executor.execute("click", { x: p.x, y: p.y, ...extraArgs });
}

export async function runReferenceStep(cdp, executor, step) {
  if (step.tool) return executor.execute(step.tool, step.args ?? {});
  if (step.clickCss) return pointAndClick(cdp, executor, `document.querySelector(${JSON.stringify(step.clickCss)})`);
  if (step.clickText) {
    const { selector, text, exact } = step.clickText;
    const expr = `[...document.querySelectorAll(${JSON.stringify(selector)})].find(el => ${exact ? `el.textContent.trim() === ${JSON.stringify(text)}` : `el.textContent.includes(${JSON.stringify(text)})`})`;
    return pointAndClick(cdp, executor, expr);
  }
  if (step.clickRowButton) {
    const { rowSelector, rowText, buttonText } = step.clickRowButton;
    const expr = `(() => { const row = [...document.querySelectorAll(${JSON.stringify(rowSelector)})].find(r => r.textContent.includes(${JSON.stringify(rowText)})); return row ? [...row.querySelectorAll('button')].find(b => b.textContent.trim() === ${JSON.stringify(buttonText)}) : null; })()`;
    return pointAndClick(cdp, executor, expr);
  }
  if (step.clickInRow) {
    const { rowSel, btnText } = step.clickInRow;
    const expr = `(() => { const row = document.querySelector(${JSON.stringify(rowSel)}); return row ? [...row.querySelectorAll('button')].find(b => b.textContent.trim() === ${JSON.stringify(btnText)}) : null; })()`;
    return pointAndClick(cdp, executor, expr);
  }
  if (step.clickInModalText) {
    const expr = `[...document.querySelectorAll('#active-modal button')].find(b => b.textContent.trim() === ${JSON.stringify(step.clickInModalText)})`;
    return pointAndClick(cdp, executor, expr);
  }
  if (step.clickOnclickContains) {
    const expr = `[...document.querySelectorAll('button')].find(b => (b.getAttribute('onclick') || '').includes(${JSON.stringify(step.clickOnclickContains)}))`;
    return pointAndClick(cdp, executor, expr);
  }
  if (step.fill || step.fillRaw !== undefined) {
    if (step.fill) {
      await pointAndClick(cdp, executor, `document.querySelector(${JSON.stringify(step.fill.selector)})`);
      await executor.execute("key", { key: "a", modifiers: ["ctrl"] });
      await executor.execute("type", { text: step.fill.text });
      return executor.execute("key", { key: "Tab" });
    }
    await executor.execute("key", { key: "a", modifiers: ["ctrl"] });
    return executor.execute("type", { text: step.fillRaw });
  }
  if (step.keySeq) {
    let last;
    for (const k of step.keySeq) last = await executor.execute("key", { key: k });
    return last;
  }
  if (step.scrollContainerBottom) {
    const sel = JSON.stringify(step.scrollContainerBottom);
    const box = await rectOf(cdp, `document.querySelector(${sel})`);
    for (let i = 0; i < 6; i += 1) {
      await executor.execute("scroll", { x: box.x, y: Math.min(700, box.y), deltaY: 500 });
      await sleep(140);
    }
    return { isError: false, content: [{ type: "text", text: "scrolled container" }] };
  }
  if (step.scrollRowIntoView) {
    const { containerSelector, rowSelector, rowText } = step.scrollRowIntoView;
    const sel = JSON.stringify(containerSelector);
    for (let i = 0; i < 12; i += 1) {
      const found = await cdp.evaluate(`(() => {
        const c = document.querySelector(${sel});
        const r = [...c.querySelectorAll(${JSON.stringify(rowSelector)})].find(el => el.textContent.includes(${JSON.stringify(rowText)}));
        return Boolean(r);
      })()`);
      if (found) return { isError: false, content: [{ type: "text", text: "row loaded" }] };
      const cr = await rectOf(cdp, `document.querySelector(${sel})`);
      await executor.execute("scroll", { x: cr.x, y: cr.y, deltaY: 520 });
      await sleep(120);
    }
    return { isError: true, content: [{ type: "text", text: "lazy row never loaded" }] };
  }
  if (step.copyCellToField) {
    const { cellId, fieldSelector } = step.copyCellToField;
    await pointAndClick(cdp, executor, `document.querySelector("#tab-sheet")`);
    await pointAndClick(cdp, executor, `document.querySelector('[data-cell="' + ${JSON.stringify(cellId)} + '"]')`);
    await executor.execute("screenshot");
    const val = await cdp.evaluate(`(() => { const el = document.querySelector('[data-cell="' + ${JSON.stringify(cellId)} + '"] input'); return el ? el.value : document.querySelector('[data-cell="' + ${JSON.stringify(cellId)} + '"]').textContent.trim(); })()`);
    await pointAndClick(cdp, executor, `document.querySelector("#commit-cell")`);
    await pointAndClick(cdp, executor, `document.querySelector("#tab-ide")`);
    await pointAndClick(cdp, executor, `document.querySelector(${JSON.stringify(fieldSelector)})`);
    await executor.execute("key", { key: "a", modifiers: ["ctrl"] });
    await executor.execute("type", { text: val });
    return executor.execute("key", { key: "Tab" });
  }
  if (step.setSlider) {
    const { selector, value } = step.setSlider;
    const info = await cdp.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { left: r.left, width: r.width, y: r.top + r.height / 2, min: Number(el.min || 0), max: Number(el.max || 100), step: Number(el.step || 1), cur: Number(el.value) };
    })()`);
    if (!info) throw new Error("slider missing: " + selector);
    const fromX = info.left + ((info.cur - info.min) / (info.max - info.min)) * info.width;
    const toX = info.left + ((value - info.min) / (info.max - info.min)) * info.width;
    await executor.execute("drag", { x1: fromX, y1: info.y, x2: toX, y2: info.y, steps: 20 });
    for (let i = 0; i < 30; i += 1) {
      const cur = Number(await cdp.evaluate(`Number(document.querySelector(${JSON.stringify(selector)}).value)`));
      if (cur === value) break;
      const diffSteps = Math.round((value - cur) / info.step);
      if (diffSteps === 0) break;
      await executor.execute("key", { key: diffSteps > 0 ? "ArrowRight" : "ArrowLeft" });
      if (Math.abs(diffSteps) === 1 && info.step < 1) await sleep(30);
    }
    return executor.execute("screenshot");
  }
  return { isError: true, content: [{ type: "text", text: "unsupported reference step" }] };
}

// Shared desktop shell for long-horizon multi-app computer-use tasks.
// 长程多应用 computer-use 任务共用的桌面外壳（顶部应用窗口标签 + 模态窗口宿主）。
export const SHELL_CSS = `
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, "Segoe UI", Arial, sans-serif; background: #e9eef6; color: #142033; font-size: 14px; }
  #tabbar { height: 56px; background: #0f172a; display: flex; align-items: center; gap: 10px; padding: 0 14px; }
  .apptab { height: 38px; padding: 0 18px; font-size: 14px; font-weight: 600; border-radius: 8px; border: 1px solid #475569; background: #1e293b; color: #e2e8f0; cursor: pointer; }
  .apptab.active { background: #2563eb; color: #ffffff; border-color: #93c5fd; box-shadow: 0 0 0 2px rgba(59,130,246,.3); }
  .appbadge { margin-left: auto; color: #cbd5e1; font-size: 13px; }
  #app-root { padding: 12px 16px 16px; height: 744px; overflow: hidden; }
  .win { background: #ffffff; border: 1px solid #c8d3e3; border-radius: 10px; box-shadow: 0 2px 8px rgba(15,23,42,.06); }
  .winhead { background: #f8fafc; border-bottom: 1px solid #dbe4f0; border-radius: 10px 10px 0 0; padding: 10px 16px; font-size: 15px; font-weight: 700; display: flex; align-items: center; justify-content: space-between; }
  .winbody { padding: 12px 16px; }
  .row { display: flex; align-items: center; gap: 10px; margin: 8px 0; }
  .grid { display: grid; gap: 10px; }
  .muted { color: #556478; font-size: 13px; }
  .pill { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 12px; font-weight: 600; background: #e2e8f0; color: #1e293b; }
  .pill.amber { background: #fef3c7; color: #92400e; }
  .pill.green { background: #dcfce7; color: #166534; }
  .pill.red { background: #fee2e2; color: #991b1b; }
  .pill.blue { background: #dbeafe; color: #1e40af; }
  button { font: inherit; cursor: pointer; border: 1px solid #b6c4d8; background: #ffffff; color: #142033; border-radius: 7px; padding: 7px 12px; font-size: 13px; }
  button:hover { background: #eff6ff; }
  button.primary { background: #1d4ed8; border-color: #1d4ed8; color: #fff; }
  button.danger { background: #dc2626; border-color: #b91c1c; color: #fff; }
  button.warn { background: #d97706; border-color: #b45309; color: #fff; }
  button.ghost { background: transparent; border-color: #94a3b8; }
  button.chosen { background: #2563eb; border-color: #1d4ed8; color: #fff; }
  button.done { background: #16a34a; border-color: #15803d; color: #fff; }
  button:disabled { opacity: .55; cursor: not-allowed; }
  input[type=text], input[type=number], input[type=password], textarea { font: inherit; font-size: 14px; padding: 7px 10px; border: 1px solid #94a3b8; border-radius: 6px; background: #fff; color: #0f172a; }
  input:focus, textarea:focus { outline: 2px solid #60a5fa; border-color: #2563eb; }
  input[type=range] { width: 220px; accent-color: #1d4ed8; height: 26px; }
  input[type=checkbox] { width: 16px; height: 16px; accent-color: #1d4ed8; }
  table.tbl { width: 100%; border-collapse: collapse; background: #fff; }
  table.tbl th { text-align: left; background: #f1f5f9; color: #334155; font-weight: 700; padding: 8px 10px; border-bottom: 2px solid #cbd5e1; font-size: 13px; }
  table.tbl td { padding: 8px 10px; border-bottom: 1px solid #e2e8f0; font-size: 13px; vertical-align: middle; }
  table.tbl tr.rowhl { background: #fffbeb; }
  .err { background: #fef2f2; border: 1px solid #f87171; color: #991b1b; padding: 8px 12px; border-radius: 7px; margin: 8px 0; font-weight: 600; }
  .okbox { background: #f0fdf4; border: 1px solid #4ade80; color: #166534; padding: 8px 12px; border-radius: 7px; margin: 8px 0; font-weight: 600; }
  .infobox { background: #eff6ff; border: 1px solid #93c5fd; color: #1e3a8a; padding: 8px 12px; border-radius: 7px; margin: 8px 0; }
  .inject { background: #fff7ed; border: 1px dashed #ea580c; color: #7c2d12; padding: 8px 12px; border-radius: 7px; margin: 8px 0; font-size: 13px; }
  .msg { border: 1px solid #dbe4f0; border-left: 4px solid #3b82f6; background: #fff; border-radius: 7px; padding: 9px 12px; margin: 8px 0; }
  .msg .who { font-weight: 700; margin-bottom: 4px; color: #1e3a8a; font-size: 13px; }
  #modal-root { position: fixed; inset: 0; pointer-events: none; z-index: 60; }
  .modal-backdrop { position: fixed; inset: 0; background: rgba(15,23,42,.36); pointer-events: auto; display: flex; align-items: center; justify-content: center; }
  .modal-card { background: #fff; border: 2px solid #334155; border-radius: 12px; width: 560px; max-width: 90vw; box-shadow: 0 20px 45px rgba(0,0,0,.25); overflow: hidden; }
  .modal-head { background: #1e293b; color: #fff; font-weight: 700; padding: 11px 16px; display: flex; justify-content: space-between; align-items: center; }
  .modal-body { padding: 14px 16px; max-height: 620px; overflow: auto; }
  .sheet-tbl td, .sheet-tbl th { border: 1px solid #cbd5e1; text-align: center; padding: 6px 4px; height: 34px; }
  .sheet-tbl td.cell { cursor: pointer; background: #fff; font-weight: 600; color: #1e3a8a; }
  .sheet-tbl td.cell.sel { outline: 3px solid #2563eb; background: #dbeafe; }
  .cal-grid { display: grid; grid-template-columns: repeat(7, 54px); gap: 5px; margin-top: 8px; }
  .cal-day { height: 40px; padding: 2px; text-align: center; font-size: 13px; }
  .cal-day.blocked { border-color: #f87171; background: #fff1f2; color: #991b1b; }
  .cal-day.picked { background: #16a34a; border-color: #15803d; color: #fff; font-weight: 700; }
  .kanban { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; }
  .kcol { background: #f1f5f9; border: 1px solid #cbd5e1; border-radius: 8px; padding: 8px; min-height: 420px; }
  .kcard { background: #fff; border: 1px solid #cbd5e1; border-radius: 7px; padding: 8px; margin-bottom: 8px; cursor: pointer; }
`;

export function shellPage({ title, apps, initialApp, script, extraCss = "" }) {
  const tabs = apps.map((app) => `<button class="apptab" id="tab-${app.id}" onclick="switchApp('${app.id}')">${app.label}</button>`).join("");
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><style>${SHELL_CSS}${extraCss}</style></head><body>
  <div id="tabbar">${tabs}<span class="appbadge">Desktop workspace • screen 1280x800 • use top tabs to switch app windows</span></div>
  <div id="app-root"></div>
  <div id="modal-root"></div>
  <script>
    window.__benchState = { events: [], activeApp: ${JSON.stringify(initialApp)} };
    window.__emit = (type, detail = {}) => { window.__benchState.events.push({ type, ...detail, at: Date.now() }); };
    window.__set = (patch) => { Object.assign(window.__benchState, patch); };
    window.__tabs = ${JSON.stringify(apps)};
    window.__activeApp = ${JSON.stringify(initialApp)};
    window.switchApp = (id) => {
      if (window.__activeApp === id) return;
      window.__activeApp = id;
      window.__benchState.activeApp = id;
      window.__renderTabs();
      window.__renderApp();
    };
    window.__renderTabs = () => {
      for (const app of window.__tabs) {
        const b = document.getElementById('tab-' + app.id);
        if (b) b.classList.toggle('active', app.id === window.__activeApp);
      }
    };
    window.__setModal = (html) => {
      document.getElementById('modal-root').innerHTML = html
        ? '<div class="modal-backdrop"><div class="modal-card" id="active-modal">' + html + '</div></div>'
        : '';
    };
    document.addEventListener('focusin', (e) => {
      if (e.target && e.target.tagName === 'INPUT' && e.target.type === 'text') e.target.select();
    });
    ${script}
    window.__renderTabs();
    window.__renderApp();
  </script></body></html>`;
}

export const clickStep = (selector) => ({ clickCss: selector });
export const fillStep = (selector, text) => ({ fill: { selector, text } });
export const clickTextStep = (selector, text, exact = true) => ({ clickText: { selector, text, exact } });
export const rowBtnStep = (rowSelector, rowText, buttonText) => ({ clickRowButton: { rowSelector, rowText, buttonText } });
export const keyStep = (key, modifiers) => ({ tool: "key", args: modifiers ? { key, modifiers } : { key } });
export const waitStep = (ms) => ({ tool: "wait", args: { ms } });
export const scrollIntoViewStep = (containerSelector, rowSelector, rowText) => ({
  scrollRowIntoView: { containerSelector, rowSelector, rowText },
});

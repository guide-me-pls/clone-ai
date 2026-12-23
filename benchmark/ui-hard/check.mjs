#!/usr/bin/env node
// Serve a workspace, inject checks, run headless Chrome --dump-dom, and parse
// the JSON results written into <pre id="__ui_results">.
//   node benchmark/ui-hard/check.mjs --workspace DIR --checks FILE [--width 1280] [--height 800]
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { promisify } from "node:util";

const chrome = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : fallback;
};
const workspace = resolve(flag("workspace", ""));
const checksFile = resolve(flag("checks", ""));
const width = Number(flag("width", "1280"));
const height = Number(flag("height", "800"));
if (!workspace || !checksFile) {
  console.error("usage: node benchmark/ui-hard/check.mjs --workspace DIR --checks FILE [--width N] [--height N]");
  process.exit(2);
}

const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json" };
const checkScript = await readFile(checksFile, "utf8");
const server = createServer(async (request, response) => {
  const url = new URL(request.url, "http://localhost");
  const path = decodeURIComponent(url.pathname);
  if (path === "/__checks.js") {
    response.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
    response.end(`window.addEventListener("load", () => {
  const __noMotion = document.createElement("style");
  __noMotion.textContent = "*,*::before,*::after{transition:none!important;animation:none!important}";
  document.head.appendChild(__noMotion);
  const __isVisible = (el) => {
    if (!el) return false;
    if (!el.isConnected) return false;
    let node = el;
    while (node && node.nodeType === 1) {
      if (node.hidden) return false;
      const style = getComputedStyle(node);
      if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return false;
      if (node.tagName === "DIALOG" && !node.open) return false;
      node = node.parentElement;
    }
    return true;
  };
  window.addEventListener("unhandledrejection", (event) => {
    const pre = document.getElementById("__ui_results") || document.createElement("pre");
    pre.id = "__ui_results";
    pre.textContent = JSON.stringify([{ id: "uncaught-error", dimension: "format", passed: false, detail: "unhandled rejection: " + String(event.reason?.message || event.reason) }]);
    if (!pre.isConnected) document.body.appendChild(pre);
  });
  window.addEventListener("error", (event) => {
    if (window.__benchFinished) return;
    window.__benchError = String(event.message || "window error");
  });
  const __results = [];
  const __record = (id, dimension, value) => {
    __results.push(value === true ? { id, dimension, passed: true } : { id, dimension, passed: false, detail: String(value) });
  };
  window.__bench = {
    isVisible: __isVisible,
    check(id, dimension, fn) {
      let value;
      try { value = fn(); } catch (error) { value = error instanceof Error ? error.message : String(error); }
      __record(id, dimension, value);
    },
    async checkAsync(id, dimension, fn) {
      let value;
      try { value = await fn(); } catch (error) { value = error instanceof Error ? error.message : String(error); }
      __record(id, dimension, value);
    },
    finish() {
      window.__benchFinished = true;
      const pre = document.createElement("pre");
      pre.id = "__ui_results";
      pre.textContent = JSON.stringify(__results);
      document.body.appendChild(pre);
    },
  };
${checkScript}
});
`);
    return;
  }
  const file = join(workspace, path === "/" ? "index.html" : path.replace(/^\/+/, ""));
  try {
    let body = await readFile(file, "utf8");
    if (file.endsWith(".html") && !url.searchParams.has("__frame")) {
      const tag = '<script src="/__checks.js"></script>';
      body = body.includes("</body>") ? body.replace(/<\/body>/i, `${tag}</body>`) : `${body}${tag}`;
    }
    response.writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream" });
    response.end(body);
  } catch {
    response.writeHead(404);
    response.end("not found");
  }
});
await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
const { port } = server.address();

let dom = "";
try {
  const run = promisify(execFile);
  const { stdout } = await run(chrome, [
    "--headless=new", "--disable-gpu", "--no-sandbox", "--hide-scrollbars",
    `--window-size=${width},${height}`, "--virtual-time-budget=8000", "--dump-dom",
    `http://127.0.0.1:${port}/`,
  ], { maxBuffer: 32 * 1024 * 1024, timeout: 60_000 });
  dom = stdout;
} catch (error) {
  console.error(`Chrome failed: ${error.message}`);
  process.exit(2);
} finally {
  server.close();
}

const match = /<pre[^>]*id="__ui_results"[^>]*>([\s\S]*?)<\/pre>/i.exec(dom);
if (!match) {
  console.error("no __ui_results element in the page; the checks script did not finish");
  process.exit(2);
}
const decoded = match[1].replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'");
const results = JSON.parse(decoded);
for (const check of results) console.log(`${check.passed ? "PASS" : "FAIL"} ${check.dimension ? `[${check.dimension}] ` : ""}${check.id}${check.detail ? ` — ${String(check.detail).replace(/\s*\n\s*/g, " ")}` : ""}`);
process.exit(results.length > 0 && results.every((check) => check.passed) ? 0 : 1);

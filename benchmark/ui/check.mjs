#!/usr/bin/env node
// Zero-dependency UI checker: serve a workspace, inject a check script, run
// headless Chrome with --dump-dom, and read the JSON results the script writes
// into <pre id="__ui_results">.
//
//   node benchmark/ui/check.mjs --workspace DIR --checks FILE [--width 1280] [--height 800]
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
  console.error("usage: node benchmark/ui/check.mjs --workspace DIR --checks FILE [--width N] [--height N]");
  process.exit(2);
}

const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json" };
const checkScript = await readFile(checksFile, "utf8");
const server = createServer(async (request, response) => {
  const path = decodeURIComponent(new URL(request.url, "http://localhost").pathname);
  if (path === "/__checks.js") {
    response.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
    response.end(`window.addEventListener("load", () => {
  // A CSS transition keeps getComputedStyle at the starting value for its
  // duration; a check that reads a colour right after a click then sees the
  // old value even though the page is correct. The checks assert final state,
  // not motion, so disable transitions and animations for the check run.
  // CSS 过渡期间 getComputedStyle 仍返回起始值；点击后立即读颜色的检查因此会看到旧值，
  // 尽管页面是对的。检查断言的是最终状态而非动效，所以检查期间禁用过渡与动画。
  const __noMotion = document.createElement("style");
  __noMotion.textContent = "*,*::before,*::after{transition:none!important;animation:none!important}";
  document.head.appendChild(__noMotion);
  const __isVisible = (el) => {
    if (!el || el.hidden) return false;
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") return false;
    if (el.tagName === "DIALOG" && !el.open) return false;
    return true;
  };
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
      const pre = document.createElement("pre");
      pre.id = "__ui_results";
      pre.textContent = JSON.stringify(__results);
      document.body.appendChild(pre);
    },
  };
${checkScript}
});`);
    return;
  }
  const file = join(workspace, path === "/" ? "index.html" : path.replace(/^\/+/, ""));
  try {
    let body = await readFile(file, "utf8");
    if (file.endsWith(".html") && !body.includes("__checks.js")) {
      body = body.replace(/<\/body>/i, '<script src="/__checks.js"></script></body>');
      if (!body.includes("__checks.js")) body += '<script src="/__checks.js"></script>';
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
  ], { maxBuffer: 32 * 1024 * 1024 });
  dom = stdout;
} finally {
  server.close();
}

const match = /<pre[^>]*id="__ui_results"[^>]*>([\s\S]*?)<\/pre>/i.exec(dom);
if (!match) {
  console.error("no __ui_results element in the page; the checks script did not run");
  process.exit(2);
}
const decoded = match[1].replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'");
const results = JSON.parse(decoded);
for (const check of results) console.log(`${check.passed ? "PASS" : "FAIL"} ${check.dimension ? `[${check.dimension}] ` : ""}${check.id}${check.detail ? ` — ${check.detail}` : ""}`);
process.exit(results.every((check) => check.passed) ? 0 : 1);

#!/usr/bin/env node
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { browserMcpServer } from "../src/integrations/browser-mcp.ts";
import { McpClient, mcpToolSpecs } from "../src/workers/mcp-client.ts";

const interactive = process.argv.includes("--interactive");
const html = `<!doctype html>
<meta charset="utf-8">
<title>Local acceptance preview</title>
<form>
  <label>Project<input name="project"></label>
  <label>Priority<select name="priority"><option value="normal">Normal</option><option value="urgent">Urgent</option></select></label>
  <button>Save draft</button>
</form>
<p role="status">Unsaved</p>
<a href="/redirect">Leave preview</a>
<script>
  document.querySelector('form').addEventListener('submit', event => {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    fetch('/receipt', { method: 'POST', body: JSON.stringify(Object.fromEntries(fields)) })
      .then(response => response.text())
      .then(text => { document.querySelector('[role=status]').textContent = text; });
  });
</script>`;

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

const workspace = await mkdtemp(join(tmpdir(), "clone-preview-eval-"));
let otherHits = 0;
const receipts = [];
const other = createServer((_request, response) => {
  otherHits += 1;
  response.end("Outside the preview");
});
const otherUrl = `http://127.0.0.1:${await listen(other)}/`;
const preview = createServer(async (request, response) => {
  if (request.url === "/receipt" && request.method === "POST") {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const received = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    receipts.push(received);
    response.end(`Saved ${received.project} (${received.priority})`);
  } else if (request.url === "/redirect") {
    response.writeHead(302, { location: otherUrl }).end();
  } else {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(html);
  }
});
const port = await listen(preview);
const server = browserMcpServer(workspace, port, { interactive });
const client = new McpClient({ servers: [server] });
const tools = mcpToolSpecs(server, client);
const call = async (name, input = {}) => {
  const qualified = `${server.id}.${name}`;
  const tool = tools.find((item) => item.name === qualified);
  assert.ok(tool, `${qualified} is not declared`);
  return tool.run({ name: qualified, input }, { workspace });
};
const success = async (name, input) => {
  const result = await call(name, input);
  assert.equal(result.isError, undefined, result.output);
  return result.output;
};
const control = (snapshot, label) => {
  const line = snapshot.split("\n").find((entry) => entry.includes(label) && entry.includes("[ref="));
  const ref = line?.match(/\[ref=([^\]]+)\]/)?.[1];
  assert.ok(ref, `no accessibility reference for ${label} in ${snapshot}`);
  return ref;
};

try {
  const start = performance.now();
  const base = `http://127.0.0.1:${port}/`;
  await success("browser_navigate", { url: base });
  const initial = await success("browser_snapshot");
  await success("browser_type", { target: control(initial, 'textbox "Project"'), text: "Clone preview" });
  const typed = await success("browser_snapshot");
  await success("browser_select_option", { target: control(typed, 'combobox "Priority"'), values: ["urgent"] });
  const selected = await success("browser_snapshot");
  await success("browser_click", { target: control(selected, 'button "Save draft"') });
  await success("browser_wait_for", { text: "Saved Clone preview (urgent)" });
  assert.match(await success("browser_snapshot"), /Saved Clone preview \(urgent\)/);
  assert.deepEqual(receipts, [{ project: "Clone preview", priority: "urgent" }]);
  await success("browser_take_screenshot", { filename: "acceptance.png" });
  const screenshot = await readFile(join(workspace, "acceptance.png"));
  assert.equal(screenshot.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");

  assert.equal((await call("browser_navigate", { url: otherUrl })).isError, true);
  const current = await success("browser_snapshot");
  await call("browser_click", { target: control(current, 'link "Leave preview"') });
  assert.equal(otherHits, 0, "the redirect must not reach the other preview");
  assert.equal((await call("browser_click", { target: "button" })).isError, true);
  assert.equal((await call("browser_snapshot", { filename: "ignored.txt" })).isError, true);

  console.log(JSON.stringify({ interactive, receipts: receipts.length, screenshotBytes: screenshot.length, otherOriginRequests: otherHits, durationMs: Math.round(performance.now() - start) }));
} finally {
  await client.close();
  await Promise.all([new Promise((resolve) => preview.close(resolve)), new Promise((resolve) => other.close(resolve))]);
  await rm(workspace, { recursive: true, force: true });
}

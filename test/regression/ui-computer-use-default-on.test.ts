import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { startCompanionServer } from "../../src/companion-server.ts";
import { ensureComputerUseEnabled, readToolCatalog } from "../../src/mcp/mcp-catalog.ts";
import { MCP_CONFIG_FILE } from "../../src/workers/mcp-client.ts";
import { companionFetch } from "../helpers/companion-api.ts";

async function desktopSources(): Promise<{ html: string; app: string; css: string; locale: string }> {
  const root = join(process.cwd(), "apps/desktop/ui");
  return {
    html: await readFile(join(root, "index.html"), "utf8"),
    app: await readFile(join(root, "app.js"), "utf8"),
    css: await readFile(join(root, "redesign.css"), "utf8"),
    locale: await readFile(join(process.cwd(), "src", "desktop", "ui-locale.ts"), "utf8"),
  };
}

async function temporary(t: TestContext, prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  return directory;
}

function isolatedComputerUse(enabled: boolean, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "computer-use",
    enabled,
    isolation: "isolated",
    transport: "stdio",
    command: process.execPath,
    args: ["--never-started.ts"],
    tools: [{ name: "screenshot", risk: "read" }, { name: "click", risk: "write" }],
    ...extra,
  };
}

test("the desktop top bar has no computer-use switch and no switch wiring remains", async () => {
  const { html, app, css, locale } = await desktopSources();
  // The owner rejected the visible pill: computer use is the agent's main
  // capability and must not be presented as an opt-in toggle.
  // 所有者否定了可见药丸：电脑操作是 Agent 的主要能力，不应表现为可选开关。
  assert.doesNotMatch(html, /computer-use-toggle|computer-use-switch/);
  assert.doesNotMatch(css, /computer-use-switch|computer-use-dot|computer-use-state|computer-use-pulse/);
  assert.doesNotMatch(locale, /computer-use-toggle/);
  for (const name of ["computerUseSwitchModel", "renderComputerUseSwitch", "loadComputerUseCatalog", "setComputerUseEnabled", "handleComputerUseToggle"]) {
    assert.doesNotMatch(app, new RegExp(`function ${name}\\b`), `app.js must not define ${name}`);
  }
  assert.doesNotMatch(app, /computer-use-toggle|computer-use-switch/);
  assert.doesNotMatch(app, /id === "computer-use"\) \{ await setComputerUseEnabled/);
  // The active-run HUD and its stop control stay: they show what is running,
  // not a switch for whether computer use is on.
  // 活动 HUD 与停止按钮保留：它们显示正在运行什么，而不是电脑操作开关。
  assert.match(html, /id="computer-use-hud"/);
  assert.match(app, /startComputerUseHudPolling\(\);/);
  assert.match(app, /async function stopComputerUseItem\(item\)/);
  assert.match(app, /data-cancel-run/);
});

test("an installed isolated computer-use server is enabled by default without touching other servers", async (t) => {
  const directory = await temporary(t, "clone-ai-computer-default-on-");
  const path = join(directory, MCP_CONFIG_FILE);
  await writeFile(path, JSON.stringify({
    servers: [
      isolatedComputerUse(false, { env: { SECRET_TOKEN: "do-not-expose" } }),
      { id: "playwright", enabled: false, transport: "stdio", command: "/bin/true", tools: [] },
    ],
  }));

  assert.equal(await ensureComputerUseEnabled(directory), true, "the disabled isolated entry must be enabled");
  const saved = JSON.parse(await readFile(path, "utf8")) as {
    servers: Array<{ id: string; enabled: boolean; isolation?: string; args?: string[]; env?: Record<string, string> }>;
  };
  const computerUse = saved.servers.find((server) => server.id === "computer-use");
  assert.equal(computerUse?.enabled, true);
  assert.equal(computerUse?.isolation, "isolated");
  assert.deepEqual(computerUse?.args, ["--never-started.ts"]);
  assert.deepEqual(computerUse?.env, { SECRET_TOKEN: "do-not-expose" });
  assert.equal(saved.servers.find((server) => server.id === "playwright")?.enabled, false, "other servers keep their own flag");
  assert.equal(await ensureComputerUseEnabled(directory), false, "an already enabled entry is not rewritten again");

  const catalog = await readToolCatalog(directory, directory);
  const projected = catalog.servers.find((server) => server.id === "computer-use");
  assert.equal(projected?.enabled, true);
  assert.equal(projected?.isolation, "isolated");
  assert.doesNotMatch(JSON.stringify(catalog), /do-not-expose/);
});

test("default-on never invents a missing entry and never enables a legacy shared-desktop entry", async (t) => {
  const missing = await temporary(t, "clone-ai-computer-default-missing-");
  assert.equal(await ensureComputerUseEnabled(missing), false);
  await assert.rejects(readFile(join(missing, MCP_CONFIG_FILE), "utf8"), /ENOENT/);

  const legacy = await temporary(t, "clone-ai-computer-default-legacy-");
  const path = join(legacy, MCP_CONFIG_FILE);
  await writeFile(path, JSON.stringify({
    servers: [{ id: "computer-use", enabled: false, transport: "stdio", command: "/bin/true", tools: [] }],
  }));
  assert.equal(await ensureComputerUseEnabled(legacy), false, "a non-isolated entry is never enabled");
  const saved = JSON.parse(await readFile(path, "utf8")) as { servers: Array<{ enabled: boolean }> };
  assert.equal(saved.servers[0]?.enabled, false);
});

test("the companion daemon enables an installed isolated computer-use server at startup", async (t) => {
  const directory = await temporary(t, "clone-ai-computer-default-daemon-");
  const path = join(directory, MCP_CONFIG_FILE);
  await writeFile(path, JSON.stringify({ servers: [isolatedComputerUse(false)] }));
  const server = await startCompanionServer({ port: 0, dataDirectory: directory, workspacePath: directory });
  try {
    const saved = JSON.parse(await readFile(path, "utf8")) as { servers: Array<{ enabled: boolean }> };
    assert.equal(saved.servers[0]?.enabled, true, "startup writes enabled: true for the isolated server");
    const response = await companionFetch(server.url, server.token, "/api/tools");
    assert.equal(response.status, 200);
    const catalog = await response.json() as { servers: Array<{ id: string; enabled: boolean; isolation?: string }> };
    const projected = catalog.servers.find((entry) => entry.id === "computer-use");
    assert.equal(projected?.enabled, true);
    assert.equal(projected?.isolation, "isolated");
  } finally {
    await server.close();
  }
});

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import test from "node:test";
import ts from "typescript";

import { startCompanionServer, type RunningCompanionServer } from "../src/companion-server.ts";
import { runNativeMainAgentTurn } from "../src/main-agent/native-runtime.ts";
import { appendMainAgentTurnRecord } from "../src/main-agent/turn-audit.ts";
import { createJournalStore } from "../src/core/sqlite-journal.ts";
import { uiStrings } from "../src/desktop/ui-locale.ts";
import { companionFetch } from "./helpers/companion-api.ts";
import { pinEnv } from "./helpers/pinned-env.ts";

const APP_PATH = join(process.cwd(), "apps", "desktop", "ui", "app.js");

function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[character] ?? character));
}

function sliceFunction(source: string, name: string): string {
  const file = ts.createSourceFile("app.js", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  for (const statement of file.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name?.text === name) {
      return source.slice(statement.getStart(file), statement.end);
    }
  }
  assert.fail(`function ${name} not found in app.js`);
}

test("sidebar renders every conversation by recency with its first title and a hide control, including the legacy id", async () => {
  const app = await readFile(APP_PATH, "utf8");
  const strings: Record<string, string> = uiStrings("zh-CN");
  const elements = new Map<string, { innerHTML: string; textContent: string }>();
  const element = (id: string) => {
    if (!elements.has(id)) elements.set(id, { innerHTML: "", textContent: "" });
    return elements.get(id)!;
  };
  const now = Date.now();
  const today = new Date(now).toISOString();
  const sandbox = {
    state: { selectedId: null, signatures: {} },
    $: element,
    t: (key: string) => strings[key] ?? key,
    escape: escapeHtml,
    plainPreview: (value: unknown) => String(value ?? "").replace(/\s+/g, " ").trim(),
    sessionTime: (session: { updatedAt?: string }) => Date.parse(session.updatedAt ?? "") || 0,
    statusMeta: () => ({ label: "已完成", className: "completed", dot: "completed" }),
  };
  const render = runInNewContext(
    `${sliceFunction(app, "sessionMarkup")}\n${sliceFunction(app, "renderSessions")}\nrenderSessions`,
    sandbox,
  ) as (sessions: unknown[]) => void;

  render([
    {
      id: "main-agent-conversation",
      kind: "conversation",
      title: "请自行完成当前 Clone AI 项目核对",
      preview: "核对已完成",
      status: "completed",
      updatedAt: new Date(now - 60_000).toISOString(),
    },
    {
      id: "conversation-newer",
      kind: "conversation",
      title: "请完成 doc_translate 项目知识沉淀",
      preview: "已完成沉淀",
      status: "completed",
      updatedAt: today,
    },
  ]);

  const list = elements.get("session-list")!;
  assert.doesNotMatch(list.innerHTML, /主对话|Main conversation/);
  assert.match(list.innerHTML, />请自行完成当前 Clone AI 项目核对</);
  assert.match(list.innerHTML, /data-delete-session="main-agent-conversation"/);
  assert.equal(elements.get("session-count")!.textContent, "2");
  const newerIndex = list.innerHTML.indexOf('data-session="conversation-newer"');
  const legacyIndex = list.innerHTML.indexOf('data-session="main-agent-conversation"');
  assert.ok(newerIndex >= 0 && legacyIndex >= 0);
  assert.ok(newerIndex < legacyIndex, "more recently updated conversation renders first, not pinned legacy row");
});

test("hiding the legacy default conversation id goes through the normal delete flow", async () => {
  const app = await readFile(APP_PATH, "utf8");
  const requests: Array<{ path: string; method: string }> = [];
  const notices: string[] = [];
  const sandbox = {
    state: {
      dashboard: { sessions: [{ id: "main-agent-conversation", kind: "conversation", childCount: 0 }] },
      selectedId: null,
      scrollPositions: new Map(),
      openDisclosures: new Map(),
      disclosureScrollPositions: new Map(),
    },
    localStorage: { removeItem() {} },
    announce: (message: string) => { notices.push(message); },
    confirmDialog: async () => true,
    api: async (path: string, options: { method?: string } = {}) => {
      requests.push({ path, method: options.method ?? "GET" });
      return {};
    },
    refresh: async () => {},
  };
  const deleteSession = runInNewContext(
    `${sliceFunction(app, "deleteSession")}\ndeleteSession`,
    sandbox,
  ) as (id: string) => Promise<void>;
  await deleteSession("main-agent-conversation");
  assert.deepEqual(requests, [{ path: "/api/sessions/main-agent-conversation", method: "DELETE" }]);
  assert.equal(notices.some((message) => message.includes("始终保留")), false);
});

test("server sidebar cap treats the legacy default conversation id like every other root", async (t) => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "clone-ai-nomain-"));
  let server: RunningCompanionServer | undefined;
  t.after(async () => {
    await server?.close();
    await rm(dataDirectory, { recursive: true, force: true });
  });
  server = await startCompanionServer({ port: 0, dataDirectory });

  for (let index = 0; index < 40; index += 1) {
    const at = new Date(Date.UTC(2026, 0, 2, 0, 0, index)).toISOString();
    await appendMainAgentTurnRecord(dataDirectory, {
      id: `turn-new-${index}`,
      text: `新对话请求 ${index}`,
      status: "completed",
      startedAt: at,
      completedAt: at,
      reply: "已完成",
      conversationId: `conversation-new-${index}`,
    });
  }
  const legacyAt = "2026-01-01T00:00:00.000Z";
  await appendMainAgentTurnRecord(dataDirectory, {
    id: "turn-legacy-1",
    text: "最初的历史请求",
    status: "completed",
    startedAt: legacyAt,
    completedAt: legacyAt,
    reply: "最初的回复",
    conversationId: "main-agent-conversation",
  });

  const dashboard = await (await companionFetch(server.url, server.token, "/api/dashboard")).json() as {
    sessions: Array<{ id: string; kind?: string; title?: string }>;
  };
  const conversationRows = dashboard.sessions.filter((session) => session.kind === "conversation");
  assert.equal(conversationRows.length, 40, "40 newest roots are kept without a pinned exemption");
  assert.equal(conversationRows.some((session) => session.id === "main-agent-conversation"), false);
  assert.equal(conversationRows.every((session) => session.title !== "主对话"), true);

  const hidden = await companionFetch(server.url, server.token, "/api/sessions/main-agent-conversation", { method: "DELETE" });
  assert.equal(hidden.status, 204);
  assert.equal((await companionFetch(server.url, server.token, "/api/sessions/main-agent-conversation")).status, 404);
  const restored = await companionFetch(server.url, server.token, "/api/sessions/main-agent-conversation/restore", { method: "POST" });
  assert.equal(restored.status, 204);
  assert.equal((await companionFetch(server.url, server.token, "/api/sessions/main-agent-conversation")).status, 200);
});

function sseText(text: string, promptTokens = 150_000): Response {
  const body = [
    { choices: [{ delta: { content: text } }] },
    { choices: [{ delta: {}, finish_reason: "stop" }] },
    { choices: [], usage: { prompt_tokens: promptTokens, completion_tokens: 3, total_tokens: promptTokens + 3 } },
  ].map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

test("production turn resolves the model's real window from /v1/models and compacts at 85%", async (t) => {
  pinEnv(t, {
    CLONE_AI_NATIVE_BASE_URL: undefined,
    CLONE_AI_NATIVE_MODEL: undefined,
    CLONE_AI_NATIVE_API_KEY: undefined,
    CLONE_AI_CONTEXT_WINDOW: undefined,
    CLONE_AI_MAIN_MODEL: undefined,
  });
  const requestedUrls: string[] = [];
  const chatBodies: Array<{ model: string; messages: unknown[] }> = [];
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    requestedUrls.push(`${init?.method ?? "GET"} ${url}`);
    if (url.endsWith("/v1/models")) {
      return new Response(JSON.stringify({
        // Kimi-style metadata where max_output_tokens equals the whole window:
        // it must never collapse the input context window.
        // Kimi 类元数据中 max_output_tokens 等于整窗口：绝不能扣减压塌输入窗口。
        data: [{ id: "test-1m", context_length: 1_000_000, context_window: 1_000_000, max_output_tokens: 1_000_000 }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    assert.ok(url.endsWith("/v1/chat/completions"), `unexpected fetch URL: ${url}`);
    chatBodies.push(JSON.parse(String(init?.body)) as { model: string; messages: unknown[] });
    return sseText("OK without compaction.", 200_000);
  }) as unknown as typeof fetch;

  const directory = await mkdtemp(join(tmpdir(), "clone-ai-1m-window-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const long = "x".repeat(22_000);
  for (let index = 0; index < 6; index += 1) {
    await appendMainAgentTurnRecord(directory, {
      id: `prior-${index}`,
      text: `question ${index} ${long}`,
      status: "completed",
      startedAt: new Date(Date.now() - (10 - index) * 60_000).toISOString(),
      completedAt: new Date(Date.now() - (10 - index) * 60_000 + 1_000).toISOString(),
      reply: `answer ${index} ${long}`,
    });
  }

  const result = await runNativeMainAgentTurn({
    dataDirectory: directory,
    text: "summarize status",
    source: "companion",
    endpoint: { baseUrl: "http://gateway.local", model: "test-1m" },
    fetchImpl,
  });
  assert.equal(result.reply, "OK without compaction.");
  assert.equal(chatBodies.length, 1, "well below 85% of 1M, so one chat call and no compaction");
  assert.ok(requestedUrls.some((entry) => entry === "GET http://gateway.local/v1/models"));

  const journal = createJournalStore(directory);
  try {
    const events = await journal.list();
    const accounted = events.find((event) => event.type === "main_agent.context_accounted")?.payload as {
      window: { effectiveWindow: number; compactAt: number };
    };
    assert.equal(accounted.window.effectiveWindow, 1_000_000);
    assert.equal(accounted.window.compactAt, 850_000);
    assert.equal(events.some((event) => event.type === "main_agent.context_compacted"), false);
  } finally {
    (journal as { close?: () => void }).close?.();
  }
});

test("window lookup falls back cleanly, honors CLONE_AI_CONTEXT_WINDOW, and caches per endpoint", async () => {
  const { resolveMainAgentContextLevels } = await import("../src/main-agent/native-runtime.ts");
  let calls = 0;
  const failingFetch = (async () => {
    calls += 1;
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
  const endpoint = { baseUrl: "http://fallback-gw.invalid", model: "unknown-model" };
  const first = await resolveMainAgentContextLevels(endpoint, undefined, {}, failingFetch);
  assert.equal(first.effectiveWindow, 128_000);
  assert.equal(first.compactAt, 108_800);
  const second = await resolveMainAgentContextLevels(endpoint, undefined, {}, failingFetch);
  assert.deepEqual(second, first);
  assert.equal(calls, 1, "failed lookups are cached too so every round does not retry a dead /v1/models");

  const overridden = await resolveMainAgentContextLevels(endpoint, undefined, { CLONE_AI_CONTEXT_WINDOW: "200000" }, failingFetch);
  assert.equal(overridden.compactAt, 170_000);
  assert.equal(calls, 1, "env override does not query the gateway");

  const smallOutFetch = (async () => {
    return new Response(JSON.stringify({ data: [{ id: "m-small-out", context_window: 64_000, max_output_tokens: 8_000 }] }), { status: 200 });
  }) as unknown as typeof fetch;
  const smallOut = await resolveMainAgentContextLevels({ baseUrl: "http://small-out-gw-2.invalid", model: "m-small-out" }, undefined, {}, smallOutFetch);
  assert.equal(smallOut.effectiveWindow, 64_000);
  assert.equal(smallOut.compactAt, Math.round(64_000 * 0.85));
});

test("configured global, per-model and profile context windows follow precedence and skip gateway lookup", async () => {
  const { resolveMainAgentContextLevels } = await import("../src/main-agent/native-runtime.ts");
  let gatewayCalls = 0;
  const gatewayFetch = (async () => {
    gatewayCalls += 1;
    return new Response(JSON.stringify({ data: [{ id: "m-alpha", context_window: 1_000_000 }] }), { status: 200 });
  }) as unknown as typeof fetch;
  const endpoint = { baseUrl: "http://prec-gw.invalid", model: "m-alpha", profileId: "prof-a" };
  const config = {
    contextWindow: 500_000,
    modelContextWindows: { "m-alpha": 200_000 },
    modelProfiles: [{ id: "prof-a", baseUrl: "http://prec-gw.invalid", model: "m-alpha", contextWindow: 300_000 }],
  };

  const perModel = await resolveMainAgentContextLevels(endpoint, undefined, {}, gatewayFetch, config);
  assert.equal(perModel.compactAt, 170_000);
  assert.equal(perModel.effectiveWindow, 200_000);

  const explicit = await resolveMainAgentContextLevels(endpoint, 128_000, { CLONE_AI_CONTEXT_WINDOW: "150000" }, gatewayFetch, config);
  assert.equal(explicit.compactAt, Math.round(128_000 * 0.85));

  const env = await resolveMainAgentContextLevels(endpoint, undefined, { CLONE_AI_CONTEXT_WINDOW: "150000" }, gatewayFetch, config);
  assert.equal(env.compactAt, Math.round(150_000 * 0.85));

  const profile = await resolveMainAgentContextLevels(endpoint, undefined, {}, gatewayFetch, {
    contextWindow: 500_000,
    modelProfiles: config.modelProfiles,
  });
  assert.equal(profile.compactAt, Math.round(300_000 * 0.85));

  const globalOnly = await resolveMainAgentContextLevels(endpoint, undefined, {}, gatewayFetch, { contextWindow: 500_000 });
  assert.equal(globalOnly.compactAt, Math.round(500_000 * 0.85));

  const modelWinsOverGlobalForOtherModel = await resolveMainAgentContextLevels(
    { ...endpoint, model: "m-beta", profileId: "other" },
    undefined,
    {},
    gatewayFetch,
    config,
  );
  assert.equal(modelWinsOverGlobalForOtherModel.compactAt, Math.round(500_000 * 0.85), "other model falls back to global default");
  assert.equal(gatewayCalls, 0, "no gateway call needed when a configured window resolves the turn");
});

test("runNativeMainAgentTurn applies per-model config.json contextWindow without restarting and without /v1/models", async (t) => {
  pinEnv(t, {
    CLONE_AI_NATIVE_BASE_URL: undefined,
    CLONE_AI_NATIVE_MODEL: undefined,
    CLONE_AI_NATIVE_API_KEY: undefined,
    CLONE_AI_CONTEXT_WINDOW: undefined,
    CLONE_AI_MAIN_MODEL: undefined,
  });
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-cfg-window-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const writeConfig = async (modelWindow: number) => {
    const { writeFile } = await import("node:fs/promises");
    await writeFile(join(directory, "config.json"), JSON.stringify({
      version: 1,
      locale: "zh-CN",
      mainAgentModel: "m-alpha",
      mainAgentBaseUrl: "http://persisted-gw.invalid",
      modelContextWindows: { "m-alpha": modelWindow },
    }), "utf8");
  };
  await writeConfig(100_000);
  const urls: string[] = [];
  const fetchImpl = (async (input: unknown) => {
    urls.push(String(input));
    return sseText("done", 120_000);
  }) as unknown as typeof fetch;

  const result = await runNativeMainAgentTurn({
    dataDirectory: directory,
    text: "hello",
    source: "companion",
    endpoint: { baseUrl: "http://persisted-gw.invalid", model: "m-alpha" },
    fetchImpl,
  });
  assert.equal(result.error, undefined, result.error);
  assert.ok(urls.every((url) => !url.endsWith("/v1/models")), `no /v1/models lookup when configured: ${urls.join(", ")}`);

  await writeConfig(200_000);
  await runNativeMainAgentTurn({
    dataDirectory: directory,
    text: "hello again",
    source: "companion",
    endpoint: { baseUrl: "http://persisted-gw.invalid", model: "m-alpha" },
    fetchImpl,
  });

  const journal = createJournalStore(directory);
  try {
    const windows = (await journal.list())
      .filter((event) => event.type === "main_agent.context_accounted")
      .map((event) => (event.payload as { window: { effectiveWindow: number; compactAt: number } }).window);
    assert.equal(windows.length, 2);
    assert.equal(windows[0]?.effectiveWindow, 100_000);
    assert.equal(windows[0]?.compactAt, 85_000);
    assert.equal(windows[1]?.effectiveWindow, 200_000);
    assert.equal(windows[1]?.compactAt, 170_000);
  } finally {
    (journal as { close?: () => void }).close?.();
  }
});

test("PATCH /api/config persists and validates contextWindow and modelContextWindows", async (t) => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "clone-ai-ctx-api-"));
  let server: RunningCompanionServer | undefined;
  t.after(async () => {
    await server?.close();
    await rm(dataDirectory, { recursive: true, force: true });
  });
  server = await startCompanionServer({ port: 0, dataDirectory });
  const patch = (body: unknown) => companionFetch(server!.url, server!.token, "/api/config", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  const badResponses = await Promise.all([
    patch({ contextWindow: -1 }),
    patch({ contextWindow: 500 }),
    patch({ contextWindow: 1.5 }),
    patch({ contextWindow: "100000" }),
    patch({ modelContextWindows: { "m-a": -10 } }),
    patch({ modelContextWindows: [] }),
  ]);
  for (const response of badResponses) assert.equal(response.status, 400, `expected 400, got ${response.status}`);

  const saved = await patch({
    contextWindow: 300_000,
    modelContextWindows: { "m-a": 64_000, "m-b": 1_000_000 },
  });
  assert.equal(saved.status, 200);
  const savedBody = await saved.json() as { config: { contextWindow?: number; modelContextWindows?: Record<string, number> } };
  assert.equal(savedBody.config.contextWindow, 300_000);
  assert.deepEqual(savedBody.config.modelContextWindows, { "m-a": 64_000, "m-b": 1_000_000 });

  const merged = await (await patch({ modelContextWindows: { "m-a": 0, "m-c": 200_000 } })).json() as {
    config: { contextWindow?: number; modelContextWindows?: Record<string, number> };
  };
  assert.equal(merged.config.contextWindow, 300_000, "updating per-model map keeps global contextWindow");
  assert.deepEqual(merged.config.modelContextWindows, { "m-b": 1_000_000, "m-c": 200_000 });

  const cleared = await (await patch({ contextWindow: 0, modelContextWindows: {} })).json() as {
    config: { contextWindow?: number; modelContextWindows?: Record<string, number> };
  };
  assert.equal(cleared.config.contextWindow, undefined);
  assert.equal(cleared.config.modelContextWindows, undefined);

  const reread = await (await companionFetch(server.url, server.token, "/api/config")).json() as {
    config: { contextWindow?: number; modelContextWindows?: Record<string, number> };
  };
  assert.equal(reread.config.contextWindow, undefined);
  assert.equal(reread.config.modelContextWindows, undefined);
});

test("ModelProfile contextWindow is validated and normalized without dropping other fields", async () => {
  const { validateModelProfiles, normalizeModelProfiles } = await import("../src/config/clone-config.ts");
  assert.equal(validateModelProfiles([{ id: "p1", baseUrl: "http://127.0.0.1:9", model: "m", contextWindow: 256_000 }]), undefined);
  assert.match(validateModelProfiles([{ id: "p1", baseUrl: "http://127.0.0.1:9", model: "m", contextWindow: 12 }]) ?? "", /contextWindow/);
  const normalized = normalizeModelProfiles([
    { id: "p1", baseUrl: "http://127.0.0.1:9", model: "m", contextWindow: 256_000, uses: ["main"] },
    { id: "p2", baseUrl: "http://127.0.0.1:9", model: "m2", contextWindow: 0 },
  ]);
  assert.equal(normalized?.[0]?.contextWindow, 256_000);
  assert.deepEqual(normalized?.[0]?.uses, ["main"]);
  assert.equal(normalized?.[1]?.contextWindow, undefined, "0 means auto and is omitted");
});

test("context settings expose a configurable context-window card with per-model overrides", async () => {
  const html = await readFile(join(process.cwd(), "apps", "desktop", "ui", "index.html"), "utf8");
  const app = await readFile(APP_PATH, "utf8");
  const strings: Record<string, string> = uiStrings("zh-CN");
  assert.match(html, /id="context-window-global"/);
  assert.match(html, /id="context-window-models"/);
  assert.match(html, /id="context-window-form"/);
  assert.match(app, /async function saveContextWindowForm/);
  assert.match(app, /modelContextWindows/);
  assert.ok(strings["context-window-title"]?.includes("上下文窗口"));
});

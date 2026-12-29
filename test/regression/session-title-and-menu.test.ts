import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

import { startCompanionServer, type RunningCompanionServer } from "../../src/companion-server.ts";
import { uiStrings } from "../../src/desktop/ui-locale.ts";
import {
  MANUAL_CONVERSATION_TITLE_MAX_CHARS,
  cleanManualConversationTitle,
  readConversationTitles,
  renameConversationTitle,
  setConversationTitleCompleterForTest,
  scheduleConversationTitle,
  writeConversationTitle,
} from "../../src/main-agent/conversation-title.ts";
import { appendMainAgentTurnRecord, type MainAgentTurnRecord } from "../../src/main-agent/turn-audit.ts";
import { SessionStore } from "../../src/sessions/session-store.ts";
import { companionFetch } from "../helpers/companion-api.ts";

const UI = join(process.cwd(), "apps", "desktop", "ui");

function turn(id: string, conversationId: string, text: string, minute: number): MainAgentTurnRecord {
  const at = `2026-12-27T10:${String(minute).padStart(2, "0")}:00.000Z`;
  return {
    id,
    text,
    status: "completed",
    startedAt: at,
    completedAt: at,
    reply: "完成",
    conversationId,
  };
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

async function companion(t: TestContext): Promise<{ url: string; token: string; dataDirectory: string }> {
  const dataDirectory = await mkdtemp(join(tmpdir(), "clone-session-menu-"));
  const workspacePath = await mkdtemp(join(tmpdir(), "clone-session-menu-ws-"));
  let server: RunningCompanionServer | undefined;
  t.after(async () => {
    await server?.close();
    await rm(dataDirectory, { recursive: true, force: true });
    await rm(workspacePath, { recursive: true, force: true });
  });
  server = await startCompanionServer({ port: 0, dataDirectory, workspacePath });
  return { url: server.url, token: server.token, dataDirectory };
}

test("manual conversation titles persist beyond ten characters and block automatic overwrites", async () => {
  const directory = await mkdtemp(join(tmpdir(), "clone-manual-title-"));
  try {
    assert.equal(cleanManualConversationTitle("  项目\n  排查记录  "), "项目 排查记录");
    assert.equal(cleanManualConversationTitle("   "), undefined);
    assert.equal(cleanManualConversationTitle("a".repeat(MANUAL_CONVERSATION_TITLE_MAX_CHARS + 1)), undefined);

    const manual = "这是一个所有者手动填写且超过十个字符的完整标题";
    const record = await renameConversationTitle(directory, "conversation-manual", manual);
    assert.equal(record?.title, manual);
    assert.equal(record?.source, "manual");
    assert.equal(Array.from(record?.title ?? "").length > 10, true);

    await writeConversationTitle(directory, "conversation-manual", {
      title: "模型想覆盖",
      updatedAt: "2026-12-27T11:00:00.000Z",
      upToTurnCount: 4,
      model: "test-model",
    });
    const stored = (await readConversationTitles(directory))["conversation-manual"];
    assert.equal(stored?.title, manual);
    assert.equal(stored?.source, "manual");

    const turns = [
      turn("t1", "conversation-manual", "继续排查", 1),
      turn("t2", "conversation-manual", "继续排查", 2),
      turn("t3", "conversation-manual", "继续排查", 3),
      turn("t4", "conversation-manual", "继续排查", 4),
      turn("t5", "conversation-manual", "继续排查", 5),
    ];
    let calls = 0;
    setConversationTitleCompleterForTest(async () => {
      calls += 1;
      return "自动标题";
    });
    scheduleConversationTitle({
      dataDirectory: directory,
      conversationId: "conversation-manual",
      turns,
      stored,
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(calls, 0, "a manually renamed conversation must not schedule another AI title");
  } finally {
    setConversationTitleCompleterForTest(undefined);
    await rm(directory, { recursive: true, force: true });
  }
});

test("conversation pins persist and serialize concurrent updates", async () => {
  const directory = await mkdtemp(join(tmpdir(), "clone-session-pins-"));
  try {
    const store = new SessionStore(join(directory, "sessions.json"));
    await store.setConversationPinned("conversation-one", true);
    assert.deepEqual([...await store.pinnedConversationIds()], ["conversation-one"]);
    await Promise.all([
      store.setConversationPinned("conversation-two", true),
      store.setConversationPinned("conversation-three", true),
      store.setConversationPinned("conversation-one", false),
    ]);
    assert.deepEqual([...await store.pinnedConversationIds()].sort(), ["conversation-three", "conversation-two"]);
    await store.delete("conversation-two");
    assert.equal(await store.isDeleted("conversation-two"), true);
    assert.equal((await store.pinnedConversationIds()).has("conversation-two"), true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("PATCH /api/sessions/:id renames and pins conversations with validation", async (t) => {
  const { url, token, dataDirectory } = await companion(t);
  await appendMainAgentTurnRecord(dataDirectory, turn("turn-manual", "conversation-manual", "原始请求", 1));
  const patch = (body: unknown) => companionFetch(url, token, "/api/sessions/conversation-manual", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  const title = "项目\n  排查记录";
  const renamed = await patch({ title });
  assert.equal(renamed.status, 200, await renamed.clone().text());
  assert.equal((await renamed.json() as { title: string }).title, "项目 排查记录");

  const dashboard = await (await companionFetch(url, token, "/api/dashboard")).json() as {
    sessions: Array<{ id: string; title: string; pinned?: boolean }>;
  };
  assert.equal(dashboard.sessions.find((session) => session.id === "conversation-manual")?.title, "项目 排查记录");
  const view = await (await companionFetch(url, token, "/api/sessions/conversation-manual")).json() as { title: string };
  assert.equal(view.title, "项目 排查记录");

  const pinned = await patch({ pinned: true });
  assert.equal(pinned.status, 200, await pinned.clone().text());
  assert.equal((await pinned.json() as { pinned: boolean }).pinned, true);
  const pinnedDashboard = await (await companionFetch(url, token, "/api/dashboard")).json() as {
    sessions: Array<{ id: string; pinned?: boolean }>;
  };
  assert.equal(pinnedDashboard.sessions.find((session) => session.id === "conversation-manual")?.pinned, true);

  const unpinned = await patch({ pinned: false });
  assert.equal(unpinned.status, 200);
  assert.equal((await unpinned.json() as { pinned: boolean }).pinned, false);

  for (const invalid of [{ title: "   " }, { title: "a".repeat(MANUAL_CONVERSATION_TITLE_MAX_CHARS + 1) }, { pinned: "yes" }]) {
    const response = await patch(invalid);
    assert.equal(response.status, 400, JSON.stringify(invalid));
  }
});

test("pinned conversations survive the dashboard root cap", async (t) => {
  const { url, token, dataDirectory } = await companion(t);
  for (let index = 0; index < 42; index += 1) {
    const conversationId = `conversation-${String(index).padStart(2, "0")}`;
    await appendMainAgentTurnRecord(dataDirectory, turn(`turn-${index}`, conversationId, `请求 ${index}`, index % 60));
  }
  const patch = await companionFetch(url, token, "/api/sessions/conversation-00", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ pinned: true }),
  });
  assert.equal(patch.status, 200, await patch.clone().text());
  const dashboard = await (await companionFetch(url, token, "/api/dashboard")).json() as {
    sessions: Array<{ id: string; pinned?: boolean }>;
  };
  assert.equal(dashboard.sessions.length, 40);
  assert.equal(dashboard.sessions.find((session) => session.id === "conversation-00")?.pinned, true);
});

test("desktop markup and scripts expose inline title editing and a session context menu", async () => {
  const [html, app, css, zh, en] = await Promise.all([
    readFile(join(UI, "index.html"), "utf8"),
    readFile(join(UI, "app.js"), "utf8"),
    readFile(join(UI, "redesign.css"), "utf8"),
    Promise.resolve(uiStrings("zh-CN")),
    Promise.resolve(uiStrings("en")),
  ]);
  assert.match(html, /id="session-title-button"[^>]*type="button"/);
  assert.match(html, /id="session-title-input"[^>]*maxlength="80"[^>]*hidden/);
  assert.match(html, /id="session-context-menu"[^>]*role="menu"[^>]*hidden/);
  assert.match(app, /addEventListener\("contextmenu"/);
  assert.match(app, /PATCH/);
  assert.match(app, /data-session-menu-action/);
  assert.match(app, /function startSessionTitleEdit/);
  assert.match(app, /function closeSessionContextMenu/);
  assert.match(app, /function sessionMenuItems/);
  assert.match(app, /function sessionMenuGroups/);
  assert.match(app, /function openSessionSubmenu/);
  assert.match(app, /function sessionTranscriptMarkdown/);
  assert.match(app, /function copySessionMenuValue/);
  assert.match(app, /function forkSessionFromMenu/);
  assert.match(app, /function setSessionUnread/);
  assert.match(css, /\.session-context-menu\s*\{/);
  assert.match(css, /\.session-context-menu-icon\s*\{/);
  assert.match(css, /\.session-context-menu-key\s*\{/);
  assert.match(css, /\.session-context-menu-divider\s*\{/);
  assert.match(css, /\.session-context-submenu\s*\{/);
  assert.match(css, /\.session-unread-dot\s*\{/);
  assert.match(css, /\.session-title-input\s*\{/);
  assert.match(css, /\.session-group-pinned/);
  assert.equal(zh["session-rename"], "重命名");
  assert.equal(zh["session-pin"], "置顶");
  assert.equal(zh["session-unpin"], "取消置顶");
  assert.equal(zh["session-copy"], "复制");
  assert.equal(zh["session-copy-markdown"], "复制为 Markdown");
  assert.equal(zh["session-mark-unread"], "标记为未读");
  assert.equal(zh["session-fork"], "分叉");
  assert.equal(zh["pinned-sessions"], "已置顶");
  assert.equal(en["session-rename"], "Rename");
  assert.equal(en["session-pin"], "Pin");
  assert.equal(en["session-unpin"], "Unpin");
  assert.equal(en["session-copy"], "Copy");
  assert.equal(en["session-copy-markdown"], "Copy as Markdown");
  assert.equal(en["session-mark-unread"], "Mark as unread");
  assert.equal(en["session-fork"], "Fork");
  assert.equal(en["pinned-sessions"], "Pinned");
});

test("sidebar rendering groups pins and swaps a row into an inline title input", async () => {
  const app = await readFile(join(UI, "app.js"), "utf8");
  const strings: Record<string, string> = uiStrings("zh-CN");
  const elements = new Map<string, { innerHTML: string; textContent: string }>();
  const element = (id: string) => {
    if (!elements.has(id)) elements.set(id, { innerHTML: "", textContent: "" });
    return elements.get(id)!;
  };
  const now = new Date().toISOString();
  const sandbox = {
    state: {
      selectedId: null,
      signatures: {},
      sessionTitleEditor: { id: "conversation-pinned", origin: "sidebar" },
    },
    $: element,
    t: (key: string) => strings[key] ?? key,
    escape: (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (character) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    }[character] ?? character)),
    plainPreview: (value: unknown) => String(value ?? "").replace(/\s+/g, " ").trim(),
    sessionTime: (session: { updatedAt?: string }) => Date.parse(session.updatedAt ?? "") || 0,
    statusMeta: () => ({ label: "已完成", className: "completed", dot: "completed" }),
    icon: () => "<svg class=\"pin\"></svg>",
  };
  const render = runInNewContext(
    `${sliceFunction(app, "sessionMarkup")}\n${sliceFunction(app, "renderSessions")}\nrenderSessions`,
    sandbox,
  ) as (sessions: unknown[]) => void;
  render([
    { id: "conversation-pinned", kind: "conversation", title: "置顶的旧对话", status: "completed", updatedAt: "2026-12-01T00:00:00.000Z", pinned: true },
    { id: "conversation-today", kind: "conversation", title: "今天的对话", status: "completed", updatedAt: now },
  ]);
  const html = elements.get("session-list")!.innerHTML;
  assert.match(html, /session-group-pinned/);
  assert.match(html, /is-pinned/);
  assert.match(html, /session-pin-mark/);
  assert.match(html, /data-session-title-input="conversation-pinned"/);
  assert.ok(html.indexOf("置顶的旧对话") < html.indexOf("今天的对话"));
  assert.ok(html.indexOf("已置顶") < html.indexOf("今天"));
});

test("session context menu groups actions, shortcuts and submenus like the desktop reference", async () => {
  const app = await readFile(join(UI, "app.js"), "utf8");
  const strings: Record<string, string> = uiStrings("zh-CN");
  const api = runInNewContext(
    `${sliceFunction(app, "sessionMenuGroups")}\n${sliceFunction(app, "sessionMenuItems")}\n({ sessionMenuGroups, sessionMenuItems })`,
    {
      t: (key: string) => strings[key] ?? key,
    },
  ) as {
    sessionMenuGroups: (session: Record<string, unknown>, unread?: boolean) => Array<Array<{
      action: string;
      label: string;
      key: string;
      icon: string;
      danger?: boolean;
      submenu?: Array<{ action: string; label: string; key: string; icon: string }>;
    }>>;
    sessionMenuItems: (session: Record<string, unknown>, unread?: boolean) => Array<{ action: string; label: string }>;
  };
  const conversation = api.sessionMenuGroups({ id: "c1", kind: "conversation", pinned: false }, false);
  assert.equal(conversation.length, 3);
  assert.deepEqual(Array.from(conversation[0]!, (item) => item.action), ["pin", "rename", "copy", "unread"]);
  assert.deepEqual(Array.from(conversation[1]!, (item) => item.action), ["fork"]);
  assert.deepEqual(Array.from(conversation[2]!, (item) => item.action), ["delete"]);
  const copy = conversation[0]![2]!;
  assert.equal(copy.key, "C");
  assert.equal(copy.icon, "copy");
  assert.deepEqual(Array.from(copy.submenu ?? [], (item) => item.action), ["copy-markdown", "copy-last-reply", "copy-id"]);
  assert.deepEqual(Array.from(copy.submenu ?? [], (item) => item.key), ["M", "L", "I"]);
  assert.deepEqual(Array.from(copy.submenu ?? [], (item) => item.icon), ["filetext", "message", "link"]);
  const fork = conversation[1]![0]!;
  assert.equal(fork.key, "F");
  assert.equal(fork.icon, "branch");
  assert.deepEqual(Array.from(fork.submenu ?? [], (item) => item.action), ["fork-latest", "fork-first"]);
  assert.deepEqual(Array.from(fork.submenu ?? [], (item) => item.key), ["F", "S"]);
  assert.equal(conversation[0]![0]!.key, "P");
  assert.equal(conversation[0]![1]!.key, "R");
  assert.equal(conversation[0]![3]!.key, "U");
  assert.equal(conversation[2]![0]!.key, "A");
  assert.equal(conversation[2]![0]!.icon, "archive");
  assert.equal(conversation[2]![0]!.danger, true);
  const pinned = api.sessionMenuGroups({ id: "c1", kind: "conversation", pinned: true }, false);
  assert.equal(pinned[0]![0]!.label, "取消置顶");
  const unread = api.sessionMenuGroups({ id: "c1", kind: "conversation", pinned: false }, true);
  assert.equal(unread[0]![3]!.label, "标记为已读");
  assert.deepEqual(
    Array.from(api.sessionMenuItems({ id: "c1", kind: "conversation", pinned: false }, false), (item) => item.action),
    ["pin", "rename", "copy", "unread", "fork", "delete"],
  );
  assert.deepEqual(
    Array.from(api.sessionMenuGroups({ id: "run-1", kind: "task", parentId: "c1" }), (group) => Array.from(group, (item) => item.action)),
    [["delete"]],
  );
});

test("session copy helpers preserve transcript markdown and the last reply", async () => {
  const app = await readFile(join(UI, "app.js"), "utf8");
  const helpers = runInNewContext(
    `${sliceFunction(app, "splitTurnAttachments")}
${sliceFunction(app, "sessionTranscriptMarkdown")}
${sliceFunction(app, "sessionLastReply")}
({ sessionTranscriptMarkdown, sessionLastReply })`,
    {
      plainPreview: (value: unknown) => String(value ?? "").replace(/\s+/g, " ").trim(),
    },
  ) as {
    sessionTranscriptMarkdown: (session: Record<string, unknown>) => string;
    sessionLastReply: (session: Record<string, unknown>) => string;
  };
  const session = {
    id: "conversation-copy",
    title: "巡检记录",
    turns: [
      { id: "t1", input: "先看首页\n\n[attached documents: 说明.md (12 characters)]", reply: "## 结论\n\n**通过**" },
      { id: "t2", input: "再看详情", reply: "最后一条回复" },
    ],
  };
  const markdown = helpers.sessionTranscriptMarkdown(session);
  assert.match(markdown, /^# 巡检记录/);
  assert.match(markdown, /## 用户\n\n先看首页/);
  assert.match(markdown, /## Clone AI\n\n## 结论\n\n\*\*通过\*\*/);
  assert.match(markdown, /## 用户\n\n再看详情/);
  assert.doesNotMatch(markdown, /attached documents/);
  assert.equal(helpers.sessionLastReply(session), "最后一条回复");
  assert.equal(helpers.sessionLastReply({ messages: [{ role: "clone", text: "旧消息回复" }] }), "旧消息回复");
});

test("mark unread persists locally and clears only through an explicit state change", async () => {
  const app = await readFile(join(UI, "app.js"), "utf8");
  const storage = new Map<string, string>();
  const notices: string[] = [];
  const state = {
    unreadSessions: new Set<string>(),
    signatures: {},
    dashboard: { sessions: [] },
  };
  const helpers = runInNewContext(
    `const UNREAD_SESSIONS_STORAGE_KEY = "clone-ai:unread-sessions";
${sliceFunction(app, "isSessionUnread")}
${sliceFunction(app, "persistUnreadSessions")}
${sliceFunction(app, "setSessionUnread")}
({ isSessionUnread, setSessionUnread })`,
    {
      state,
      localStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => { storage.set(key, value); },
      },
      t: (key: string) => ({ "session-marked-unread": "已标记为未读。", "session-marked-read": "已标记为已读。" }[key] ?? key),
      announce: (message: string) => { notices.push(message); },
      renderSessions: () => {},
    },
  ) as {
    isSessionUnread: (id: string) => boolean;
    setSessionUnread: (id: string, unread: boolean, options?: { announceChange?: boolean }) => boolean;
  };
  assert.equal(helpers.setSessionUnread("conversation-one", true), true);
  assert.equal(helpers.isSessionUnread("conversation-one"), true);
  assert.match(storage.get("clone-ai:unread-sessions") ?? "", /conversation-one/);
  assert.equal(helpers.setSessionUnread("conversation-one", true), false);
  assert.equal(helpers.setSessionUnread("conversation-one", false), true);
  assert.equal(helpers.isSessionUnread("conversation-one"), false);
  assert.equal(JSON.parse(storage.get("clone-ai:unread-sessions") ?? "[]").length, 0);
  assert.deepEqual(notices, ["已标记为未读。", "已标记为已读。"]);
});

test("fork menu helpers choose the latest or first completed turn", async () => {
  const app = await readFile(join(UI, "app.js"), "utf8");
  const notices: string[] = [];
  const forks: Array<{ id: string; turnId: string }> = [];
  const session = {
    id: "conversation-fork",
    turns: [
      { id: "first", status: "completed", reply: "第一回复" },
      { id: "running", status: "started", reply: "" },
      { id: "latest", status: "completed", reply: "最新回复" },
    ],
  };
  const helpers = runInNewContext(
    `${sliceFunction(app, "loadSessionDetail")}
${sliceFunction(app, "forkSessionFromMenu")}
({ forkSessionFromMenu })`,
    {
      state: { currentSession: null },
      api: async () => session,
      forkConversationAtTurn: async (id: string, turnId: string) => { forks.push({ id, turnId }); },
      t: (key: string) => ({ "session-fork-empty": "没有可分叉的已完成回合。" }[key] ?? key),
      announce: (message: string, error?: boolean) => { notices.push(`${error ? "error:" : "info:"}${message}`); },
    },
  ) as {
    forkSessionFromMenu: (id: string, position: "latest" | "first") => Promise<void>;
  };
  await helpers.forkSessionFromMenu("conversation-fork", "latest");
  await helpers.forkSessionFromMenu("conversation-fork", "first");
  assert.deepEqual(forks, [
    { id: "conversation-fork", turnId: "latest" },
    { id: "conversation-fork", turnId: "first" },
  ]);
  const empty = runInNewContext(
    `${sliceFunction(app, "loadSessionDetail")}
${sliceFunction(app, "forkSessionFromMenu")}
forkSessionFromMenu`,
    {
      state: { currentSession: null },
      api: async () => ({ id: "none", turns: [{ id: "x", status: "started" }] }),
      forkConversationAtTurn: async () => { throw new Error("must not fork"); },
      t: (key: string) => ({ "session-fork-empty": "没有可分叉的已完成回合。" }[key] ?? key),
      announce: (message: string, error?: boolean) => { notices.push(`${error ? "error:" : "info:"}${message}`); },
    },
  ) as (id: string, position: "latest" | "first") => Promise<void>;
  await empty("none", "latest");
  assert.deepEqual(notices, ["error:没有可分叉的已完成回合。"]);
});

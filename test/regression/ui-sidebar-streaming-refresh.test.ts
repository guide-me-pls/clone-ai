/**
 * Regression reproduction: ui-sidebar-streaming-refresh
 *
 * A running conversation used to disappear from the sidebar until its answer
 * completed: `refresh()` returned before fetching `/api/dashboard` whenever the
 * current view owned a live stream. The sidebar list is rendered from that
 * dashboard, so it stayed on the pre-send snapshot for the whole answer.
 *
 * This loads the real `streamingConversationId`, `refreshSidebarOnly` and
 * `refresh` functions from apps/desktop/ui/app.js and drives both live-stream
 * shapes (a brand-new composing conversation and an existing selected one).
 *
 * 回归复现：ui-sidebar-streaming-refresh
 *
 * 运行中的对话过去会在回答完成前从侧栏消失：只要当前视图持有实时流，`refresh()` 就会在
 * 拉取 `/api/dashboard` 之前提前返回。侧栏由这份 Dashboard 渲染，因此整个回答期间它都停留在
 * 发送前的快照。本用例加载 apps/desktop/ui/app.js 中真实的 `streamingConversationId`、
 * `refreshSidebarOnly` 与 `refresh`，并驱动两种实时流形态（新请求正在组合、已有对话被选中）。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";

const APP_PATH = join(process.cwd(), "apps", "desktop", "ui", "app.js");

function sliceFunction(source: string, name: string): string {
  const declaration = source.indexOf(`function ${name}(`);
  assert.ok(declaration >= 0, `${name} must exist in apps/desktop/ui/app.js`);
  const start = source.slice(Math.max(0, declaration - 6), declaration) === "async "
    ? declaration - 6
    : declaration;
  const close = source.indexOf("\n}\n", declaration);
  assert.ok(close > declaration, `${name} must be a top-level function in apps/desktop/ui/app.js`);
  return source.slice(start, close + 3);
}

function loadRefresh(source: string, state: Record<string, unknown>, api: (path: string) => Promise<unknown>) {
  const refreshStart = source.indexOf("async function refresh(");
  const refreshEnd = source.indexOf("\nfunction currentStream()", refreshStart);
  assert.ok(refreshStart >= 0 && refreshEnd > refreshStart, "refresh must precede currentStream");
  const calls = {
    renderSessions: [] as unknown[],
    renderSession: [] as unknown[],
    selectSession: [] as unknown[],
    renderDecisionDock: [] as unknown[],
    api: [] as string[],
    renderSchedules: 0,
    renderSettings: 0,
  };
  const noop = () => {};
  const nodeStub = () => ({ classList: { add() {}, contains() { return false; } }, textContent: "" });
  const context = {
    state,
    api: async (path: string) => {
      calls.api.push(path);
      return api(path);
    },
    renderSessions: (sessions: unknown) => { calls.renderSessions.push(sessions); },
    renderSession: (session: unknown) => { calls.renderSession.push(session); },
    selectSession: async (id: unknown) => { calls.selectSession.push(id); },
    renderDecisionDock: (session: unknown) => { calls.renderDecisionDock.push(session); },
    performance: { now: () => 0 },
    rememberCurrentScroll: noop,
    rememberDisclosureScrolls: noop,
    applyChrome: noop,
    renderComputerUseHud: noop,
    renderSchedules: () => { calls.renderSchedules += 1; },
    renderSettings: () => { calls.renderSettings += 1; },
    renderAudit: noop,
    renderLibrary: noop,
    renderOpportunities: noop,
    renderContext: noop,
    renderMemoryCandidates: noop,
    renderSituation: noop,
    renderWhatsApp: noop,
    loadModelOptions: noop,
    refreshGateways: noop,
    announce: noop,
    $: () => nodeStub(),
    document: { querySelector: () => nodeStub() },
    requestAnimationFrame: (callback: (() => void) | undefined) => { callback?.(); },
  };
  const factory = runInNewContext(
    `${sliceFunction(source, "streamingConversationId")}
${sliceFunction(source, "refreshSidebarOnly")}
${source.slice(refreshStart, refreshEnd)}
;({ streamingConversationId, refreshSidebarOnly, refresh })`,
    context,
  ) as {
    streamingConversationId: () => string | null;
    refreshSidebarOnly: () => Promise<void>;
    refresh: (options?: { preserveScroll?: boolean; scrollToBottom?: boolean }) => Promise<void>;
  };
  return { refresh: factory.refresh, factory, calls };
}

const liveSessions = [
  { id: "conversation-old", kind: "conversation", title: "旧对话", status: "completed", updatedAt: "2026-12-28T01:00:00.000Z" },
  { id: "conversation-live", kind: "conversation", title: "正在回答的问题", status: "running", updatedAt: "2026-12-28T02:00:00.000Z" },
];

const fullResponses: Record<string, unknown> = {
  "/api/dashboard": { sessions: liveSessions, approvals: [], reviews: [], questions: [] },
  "/api/schedules": { schedules: [], occurrences: [], reportDeliveries: [] },
  "/api/settings": {},
  "/api/memory/candidates": { candidates: [] },
  "/api/situation": {},
  "/api/config": { config: {}, ui: {} },
  "/api/memory/governed": {},
  "/api/context": {},
  "/api/opportunities": { opportunities: [] },
  "/api/mobile/whatsapp": { status: {} },
};

test("a streaming new request refreshes the sidebar without re-rendering the live conversation", async () => {
  const source = await readFile(APP_PATH, "utf8");
  const state = {
    routing: false,
    attachmentsPreparing: 0,
    attachmentsPreparingSince: 0,
    selectedId: null,
    composingNew: true,
    newConversationId: "conversation-live",
    streams: new Map([["conversation-live", { stop() {} }]]),
    refreshing: false,
    sessionEpoch: 0,
    dashboard: { sessions: [] as unknown[] },
  };
  const { refresh, factory, calls } = loadRefresh(source, state, async () => ({ sessions: liveSessions }));

  assert.equal(factory.streamingConversationId(), "conversation-live");
  await refresh();

  assert.ok(calls.api.includes("/api/dashboard"));
  assert.equal(calls.renderSchedules, 1, "non-conversation panels refresh while the answer streams");
  assert.equal(calls.renderSettings, 1);
  assert.equal(calls.renderSessions.length, 1);
  assert.deepEqual(calls.renderSessions[0], liveSessions);
  assert.deepEqual(state.dashboard.sessions, liveSessions);
  assert.deepEqual(calls.renderSession, [], "the live card must not be replaced by renderSession(null)");
  assert.deepEqual(calls.selectSession, [], "the running conversation must not be re-selected");
  assert.equal(state.refreshing, false);
});

test("an existing conversation with an active stream also refreshes the sidebar", async () => {
  const source = await readFile(APP_PATH, "utf8");
  const state = {
    routing: false,
    attachmentsPreparing: 0,
    attachmentsPreparingSince: 0,
    selectedId: "conversation-live",
    composingNew: false,
    newConversationId: null,
    streams: new Map([["conversation-live", { stop() {} }]]),
    refreshing: false,
    sessionEpoch: 0,
    dashboard: { sessions: [] as unknown[] },
  };
  const { refresh, factory, calls } = loadRefresh(source, state, async () => ({ sessions: liveSessions }));

  assert.equal(factory.streamingConversationId(), "conversation-live");
  await refresh();

  assert.ok(calls.api.includes("/api/dashboard"));
  assert.equal(calls.renderSessions.length, 1);
  assert.deepEqual(calls.renderSessions[0], liveSessions);
  assert.deepEqual(calls.selectSession, [], "selectSession would reload the turn log and wipe the live card");
  assert.deepEqual(calls.renderSession, []);
  assert.equal(state.refreshing, false);
});

test("a failed sidebar refresh does not interrupt the streaming answer", async () => {
  const source = await readFile(APP_PATH, "utf8");
  const state = {
    routing: false,
    attachmentsPreparing: 0,
    attachmentsPreparingSince: 0,
    selectedId: null,
    composingNew: true,
    newConversationId: "conversation-live",
    streams: new Map([["conversation-live", { stop() {} }]]),
    refreshing: false,
    sessionEpoch: 0,
    dashboard: { sessions: [] as unknown[] },
  };
  const { refresh, calls } = loadRefresh(source, state, async () => {
    throw new Error("dashboard temporarily unavailable");
  });

  await refresh();

  assert.equal(calls.renderSessions.length, 0);
  assert.equal(state.refreshing, false, "the refresh lock must be released after an error");
});

test("a streaming refresh updates the decision dock without replacing the live card", async () => {
  const source = await readFile(APP_PATH, "utf8");
  const currentSession = liveSessions[1];
  const question = {
    id: "question-live",
    conversationId: "conversation-live",
    question: "选哪一条？",
    allowOther: false,
    choices: [{ id: "choice-a", label: "A" }, { id: "choice-b", label: "B" }],
  };
  const state = {
    routing: false,
    attachmentsPreparing: 0,
    attachmentsPreparingSince: 0,
    selectedId: "conversation-live",
    composingNew: false,
    newConversationId: null,
    streams: new Map([["conversation-live", { stop() {} }]]),
    refreshing: false,
    refreshPending: null,
    sessionEpoch: 0,
    currentSession,
    dashboard: { sessions: [] as unknown[], questions: [] as Array<{ id: string }> },
  };
  const { refresh, calls } = loadRefresh(source, state, async () => ({ sessions: liveSessions, questions: [question] }));

  await refresh();

  assert.ok(calls.api.includes("/api/dashboard"));
  assert.equal(calls.renderDecisionDock.length, 1, "streaming refresh must repaint the decision dock");
  assert.equal(calls.renderDecisionDock[0], currentSession);
  assert.equal(state.dashboard.questions[0]?.id, "question-live");
  assert.deepEqual(calls.renderSession, [], "the live response card must not be replaced");
  assert.deepEqual(calls.selectSession, [], "the live conversation must not be re-selected");
});

test("task and bare-welcome views recognize their active live streams", async () => {
  const source = await readFile(APP_PATH, "utf8");
  const task = { id: "task-live", kind: "task", parentId: "conversation-live", title: "任务" };
  const taskState = {
    routing: false,
    attachmentsPreparing: 0,
    attachmentsPreparingSince: 0,
    selectedId: "task-live",
    composingNew: false,
    newConversationId: null,
    streams: new Map([["conversation-live", { stop() {} }]]),
    refreshing: false,
    refreshPending: null,
    sessionEpoch: 0,
    currentSession: task,
    dashboard: { sessions: [...liveSessions, task] },
  };
  const taskHarness = loadRefresh(source, taskState, async () => ({ sessions: [...liveSessions, task] }));
  assert.equal(taskHarness.factory.streamingConversationId(), "conversation-live");
  await taskHarness.refresh();
  assert.ok(taskHarness.calls.api.includes("/api/dashboard"));
  assert.equal(taskHarness.calls.renderDecisionDock[0], task);
  assert.deepEqual(taskHarness.calls.renderSession, []);

  const liveViewState = {
    routing: false,
    attachmentsPreparing: 0,
    attachmentsPreparingSince: 0,
    selectedId: "task-orphan",
    composingNew: false,
    newConversationId: null,
    streams: new Map([["conversation-live", { stop() {} }]]),
    liveViews: new Map([["conversation-live", { conversationId: "conversation-live", viewId: "task-orphan", nodes: [] }]]),
    refreshing: false,
    sessionEpoch: 0,
    dashboard: { sessions: [] as unknown[] },
  };
  const liveViewHarness = loadRefresh(source, liveViewState, async () => ({ sessions: liveSessions }));
  assert.equal(liveViewHarness.factory.streamingConversationId(), "conversation-live", "the mounted view owner must resolve its parent stream even before dashboard metadata catches up");

  const welcomeState = {
    routing: false,
    attachmentsPreparing: 0,
    attachmentsPreparingSince: 0,
    selectedId: null,
    composingNew: false,
    newConversationId: "conversation-live",
    streams: new Map([["conversation-live", { stop() {} }]]),
    refreshing: false,
    refreshPending: null,
    sessionEpoch: 0,
    dashboard: { sessions: [] as unknown[] },
  };
  const welcomeHarness = loadRefresh(source, welcomeState, async () => ({ sessions: liveSessions }));
  assert.equal(welcomeHarness.factory.streamingConversationId(), "conversation-live");
  await welcomeHarness.refresh();
  assert.ok(welcomeHarness.calls.api.includes("/api/dashboard"));
  assert.equal(welcomeHarness.calls.renderDecisionDock[0], null);
  assert.deepEqual(welcomeHarness.calls.renderSession, []);
});

test("routing and attachment preparation do not suppress streaming sidebar or decision refresh", async () => {
  const source = await readFile(APP_PATH, "utf8");
  const routingState = {
    routing: true,
    attachmentsPreparing: 0,
    attachmentsPreparingSince: 0,
    selectedId: null,
    composingNew: false,
    newConversationId: null,
    streams: new Map(),
    refreshing: false,
    refreshPending: null,
    sessionEpoch: 0,
    dashboard: { sessions: [] as unknown[] },
  };
  const routingHarness = loadRefresh(source, routingState, async () => ({ sessions: liveSessions }));
  await routingHarness.refresh();
  assert.ok(routingHarness.calls.api.includes("/api/dashboard"));
  assert.equal(routingHarness.calls.renderSessions.length, 1);
  assert.deepEqual(routingHarness.calls.renderSession, []);

  const attachmentState = {
    routing: false,
    attachmentsPreparing: 1,
    attachmentsPreparingSince: 0,
    selectedId: null,
    composingNew: true,
    newConversationId: "conversation-live",
    streams: new Map([["conversation-live", { stop() {} }]]),
    refreshing: false,
    refreshPending: null,
    sessionEpoch: 0,
    dashboard: { sessions: [] as unknown[] },
  };
  const attachmentHarness = loadRefresh(source, attachmentState, async () => ({ sessions: liveSessions }));
  await attachmentHarness.refresh();
  assert.ok(attachmentHarness.calls.api.includes("/api/dashboard"));
  assert.equal(attachmentHarness.calls.renderSessions.length, 1);
  assert.equal(attachmentHarness.calls.renderDecisionDock.length, 1);
  assert.deepEqual(attachmentHarness.calls.renderSession, []);
});

test("a stale sidebar-only response cannot overwrite a newer session epoch", async () => {
  const source = await readFile(APP_PATH, "utf8");
  let resolveDashboard: (value: unknown) => void = () => {};
  const pending = new Promise<unknown>((resolve) => { resolveDashboard = resolve; });
  const state = {
    routing: false,
    attachmentsPreparing: 0,
    attachmentsPreparingSince: 0,
    selectedId: "conversation-live",
    composingNew: false,
    newConversationId: null,
    streams: new Map([["conversation-live", { stop() {} }]]),
    refreshing: false,
    refreshPending: null,
    sessionEpoch: 0,
    dashboard: { sessions: [{ id: "before" }] },
  };
  const { refresh, calls } = loadRefresh(source, state, () => pending);

  const running = refresh();
  await Promise.resolve();
  state.sessionEpoch = 1;
  resolveDashboard({ sessions: liveSessions });
  await running;

  assert.deepEqual(calls.renderSessions, []);
  assert.deepEqual(state.dashboard.sessions, [{ id: "before" }]);
  assert.equal(state.refreshing, false);
});

test("an in-flight full refresh rechecks the stream state before touching the live view", async () => {
  const source = await readFile(APP_PATH, "utf8");
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const state = {
    routing: false,
    attachmentsPreparing: 0,
    attachmentsPreparingSince: 0,
    selectedId: "conversation-live",
    composingNew: false,
    newConversationId: null,
    streams: new Map(),
    refreshing: false,
    refreshPending: null,
    sessionEpoch: 0,
    modelOptionsLoaded: true,
    gateways: [{}],
    dashboard: { sessions: [] as unknown[] },
  };
  const { refresh, calls } = loadRefresh(source, state, async (path) => {
    await gate;
    return fullResponses[path];
  });

  const running = refresh();
  await Promise.resolve();
  state.streams.set("conversation-live", { stop() {} });
  release();
  await running;

  assert.deepEqual(calls.renderSessions, [], "an in-flight full refresh must not repaint after a stream starts");
  assert.deepEqual(calls.renderSession, []);
  assert.deepEqual(calls.selectSession, []);
  assert.deepEqual(state.dashboard.sessions, []);
  assert.equal(state.refreshing, false);
});

test("a full refresh queued during a sidebar refresh runs after the lock releases", async () => {
  const source = await readFile(APP_PATH, "utf8");
  let releaseFirstDashboard: (value: unknown) => void = () => {};
  const firstDashboard = new Promise<unknown>((resolve) => { releaseFirstDashboard = resolve; });
  let firstDashboardSeen = false;
  let scheduleCalls = 0;
  let markFullStarted: () => void = () => {};
  const fullStarted = new Promise<void>((resolve) => { markFullStarted = resolve; });
  const state = {
    routing: false,
    attachmentsPreparing: 0,
    attachmentsPreparingSince: 0,
    selectedId: "conversation-live",
    composingNew: false,
    newConversationId: null,
    streams: new Map([["conversation-live", { stop() {} }]]),
    refreshing: false,
    refreshPending: null,
    sessionEpoch: 0,
    modelOptionsLoaded: true,
    gateways: [{}],
    dashboard: { sessions: [] as unknown[] },
  };
  const { refresh, calls } = loadRefresh(source, state, async (path) => {
    if (path === "/api/dashboard" && !firstDashboardSeen) {
      firstDashboardSeen = true;
      return firstDashboard;
    }
    if (path === "/api/schedules" && ++scheduleCalls === 2) markFullStarted();
    return fullResponses[path];
  });

  const sidebarRunning = refresh();
  await Promise.resolve();
  state.streams.clear();
  await refresh({ preserveScroll: false });
  assert.equal(calls.renderSchedules, 0, "the second refresh is queued, not overlapped");
  releaseFirstDashboard({ sessions: liveSessions });
  await sidebarRunning;
  await fullStarted;
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(calls.renderSchedules, 2, "the sidebar refresh renders once and the queued full refresh runs after the lock releases");
  assert.equal(state.refreshing, false);
  assert.equal(state.refreshPending, null);
});

test("queued stream payloads and conversation-scoped drafts are recognized", async () => {
  const source = await readFile(APP_PATH, "utf8");
  const start = source.indexOf("function queuedInputFromStreamEvent");
  const end = source.indexOf("async function createSession", start);
  assert.ok(start >= 0 && end > start, "queuedInputFromStreamEvent must exist before createSession");
  const queuedInputFromStreamEvent = runInNewContext(
    `${source.slice(start, end)}; queuedInputFromStreamEvent`,
    {},
  ) as (event: string, payload: Record<string, unknown>, current?: unknown) => unknown;

  assert.deepEqual(queuedInputFromStreamEvent("queued-input", { id: "q1", queued: true }, null), { id: "q1", queued: true });
  assert.deepEqual(queuedInputFromStreamEvent("done", { id: "q1", queued: true }, null), { id: "q1", queued: true });
  assert.equal(queuedInputFromStreamEvent("done", { reply: "ok" }, null), null);
  assert.deepEqual(queuedInputFromStreamEvent("done", { id: "q2", queued: true }, { id: "q1" }), { id: "q1" });
  assert.match(source, /event === "queued-input"/);
  assert.match(source, /card\.dataset\.logStatus = "queued"/);
  assert.match(source, /state\.drafts\.delete\(conversationId\);/);
  assert.doesNotMatch(source, /state\.drafts\.delete\(state\.selectedId\)/);
  assert.match(source, /const startedFromWelcome = !state\.selectedId && selectedSession === undefined;/);
  assert.match(source, /if \(startedFromWelcome\) state\.composingNew = true;/);
  assert.match(source, /if \(wasComposing && !state\.newConversationId\) state\.newConversationId = conversationId;/);
  assert.match(source, /state\.sessionEpoch = \(state\.sessionEpoch \|\| 0\) \+ 1;/);
});

test("switching sessions restores the exact live nodes without cloning them", async () => {
  const source = await readFile(APP_PATH, "utf8");
  const children: Array<Record<string, unknown>> = [];
  const content = {
    get childNodes() { return children.slice(); },
    contains(node: unknown) { return children.includes(node as Record<string, unknown>); },
    appendChild(node: Record<string, unknown>) {
      const index = children.indexOf(node);
      if (index >= 0) children.splice(index, 1);
      children.push(node);
      return node;
    },
    prepend(node: Record<string, unknown>) { children.unshift(node); },
    replaceChildren(...nodes: Array<Record<string, unknown>>) { children.splice(0, children.length, ...nodes); },
    querySelector() { return null; },
  };
  const state = {
    routing: false,
    streams: new Map([["conversation-live", { stop() {} }]]),
    liveViews: new Map(),
    signatures: {} as Record<string, unknown>,
  };
  const dock = { className: "decision-dock" };
  const queryCard = { className: "turn-query" };
  const liveCard = { className: "log-entry log-entry--live" };
  const liveView = {
    conversationId: "conversation-live",
    viewId: "conversation-live",
    nodes: [queryCard, liveCard],
    snapshot: null as Array<Record<string, unknown>> | null,
  };
  state.liveViews.set("conversation-live", liveView);
  children.push(dock, queryCard, liveCard);
  const decisions: unknown[] = [];
  const helpers = runInNewContext(
    `${source.slice(source.indexOf("function liveViewIsActive"), source.indexOf("function computerUseLabel"))}
    ;({ liveViewIsActive, liveViewForSession, mountedLiveView, captureMountedLiveView, restoreLiveViewSession, unregisterLiveView })`,
    {
      state,
      $: (id: string) => id === "conversation-inner" ? content : null,
      renderDecisionDock: (session: unknown) => { decisions.push(session); },
    },
  ) as {
    liveViewIsActive: (view: unknown) => boolean;
    liveViewForSession: (session: unknown) => unknown;
    mountedLiveView: () => unknown;
    captureMountedLiveView: () => unknown;
    restoreLiveViewSession: (view: unknown, session: unknown) => boolean;
    unregisterLiveView: (view: unknown) => void;
  };

  assert.equal(helpers.mountedLiveView(), liveView);
  assert.equal(helpers.captureMountedLiveView(), liveView);
  assert.equal(liveView.snapshot?.length, 3);
  assert.equal(liveView.snapshot?.[0], dock);
  assert.equal(liveView.snapshot?.[1], queryCard);
  assert.equal(liveView.snapshot?.[2], liveCard);
  content.replaceChildren({ className: "other-session" });
  assert.equal(helpers.mountedLiveView(), null);
  assert.equal(helpers.liveViewForSession({ id: "conversation-live" }), liveView);
  assert.equal(helpers.restoreLiveViewSession(liveView, { id: "conversation-live" }), true);
  assert.equal(content.childNodes[1], queryCard, "the original query node must be restored by identity");
  assert.equal(content.childNodes[2], liveCard, "the original live card must be restored by identity");
  assert.equal(liveView.snapshot, null);
  assert.equal((decisions.at(-1) as { id: string }).id, "conversation-live");
  helpers.unregisterLiveView(liveView);
  assert.equal(state.liveViews.size, 0);
});

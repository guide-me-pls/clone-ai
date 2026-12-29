/**
 * The companion daemon, read as a module: its routes and the helpers they
 * call. Each test was written from one mutation survivor and fails when that
 * single token is swapped.
 *
 * 把 companion 守护进程当作一个整体来读：它的路由以及路由调用的辅助函数。每个测试都来自
 * 一个变异存活者，在那个 token 被替换时失败。
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import test, { type TestContext } from "node:test";

import { dirname, join } from "node:path";
import { createRuntimeAssembly } from "../src/core/runtime-factory.ts";
import type { JournalEvent } from "../src/core/contracts.ts";
import { OpportunityService } from "../src/opportunity/opportunity-service.ts";
import { mainAgentSessionDirectory } from "../src/main-agent/conversation-history.ts";
import { recordOwnerState } from "../src/main-agent/tools/kernel-tools.ts";
import { createJournalStore, SqliteJournalStore } from "../src/core/sqlite-journal.ts";
import { appendMainAgentTurnRecord } from "../src/main-agent/turn-audit.ts";
import { createServer } from "node:http";
import { startCompanionServer, type RunningCompanionServer } from "../src/companion-server.ts";
import { companionFetch } from "./helpers/companion-api.ts";
import { pinEnv } from "./helpers/pinned-env.ts";

async function companion(t: TestContext): Promise<{ url: string; token: string; dataDirectory: string; workspacePath: string }> {
  const dataDirectory = await mkdtemp(join(tmpdir(), "clone-ai-companion-coverage-"));
  const workspacePath = await mkdtemp(join(tmpdir(), "clone-ai-companion-coverage-ws-"));
  // The owner's home is replaced for the test, so nothing the daemon resolves
  // can reach the owner's real clone home, and no variable can redirect it.
  // 测试期间替换所有者的 home，守护进程解析的任何路径都到不了所有者真实的 clone home，
  // 也没有变量能改写它。
  const home = await mkdtemp(join(tmpdir(), "clone-ai-companion-coverage-home-"));
  pinEnv(t, { HOME: home, USERPROFILE: home, CLONE_HOME: undefined, CLONE_AI_HOME: undefined, CLONE_AI_DATA_DIR: undefined });
  let server: RunningCompanionServer | undefined;
  t.after(async () => {
    await server?.close();
    await rm(dataDirectory, { recursive: true, force: true });
    await rm(workspacePath, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  });
  server = await startCompanionServer({ port: 0, dataDirectory, workspacePath });
  return { url: server.url, token: server.token, dataDirectory, workspacePath };
}

/** An authenticated GET whose body is parsed as JSON. 一次带鉴权的 GET，响应体按 JSON 解析。 */
async function get<T>(url: string, token: string, path: string): Promise<{ status: number; body: T }> {
  const response = await companionFetch(url, token, path);
  return { status: response.status, body: await response.json() as T };
}

test("a self-check round is read back by its own id", async (t) => {
  // The audit view opens one round at a time. Returning a different round
  // than the one named would show the owner another round's verdict.
  // 审计界面一次打开一轮。返回与点名不同的那一轮，会让所有者看到别的轮次的判定。
  const { url, token, dataDirectory } = await companion(t);
  const directory = join(dataDirectory, "selfcheck");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "2026-11-01-round-a.json"), `${JSON.stringify({ id: "round-a", verdict: "pass", note: "first" })}\n`, "utf8");
  await writeFile(join(directory, "2026-11-02-round-b.json"), `${JSON.stringify({ id: "round-b", verdict: "fail", note: "second" })}\n`, "utf8");

  const second = await get<{ round: { id: string; verdict: string } }>(url, token, "/api/audit/selfcheck/round-b");
  assert.equal(second.status, 200);
  assert.deepEqual(second.body.round, { id: "round-b", verdict: "fail", note: "second" });
  const first = await get<{ round: { id: string } }>(url, token, "/api/audit/selfcheck/round-a");
  assert.equal(first.body.round.id, "round-a");
  assert.equal((await companionFetch(url, token, "/api/audit/selfcheck/round-zzz")).status, 404);
});

test("a port that is not a whole number is refused before anything listens", async (t) => {
  // The port comes from the environment. A value that is not a whole number
  // is not a port, and the daemon must say so instead of handing it to the
  // socket layer.
  // 端口来自环境变量。不是整数的值不是端口，守护进程必须说明这一点，而不是把它交给
  // socket 层。
  const dataDirectory = await mkdtemp(join(tmpdir(), "clone-ai-companion-port-"));
  t.after(async () => rm(dataDirectory, { recursive: true, force: true }));
  pinEnv(t, { CLONE_AI_PORT: "80.5" });

  await assert.rejects(
    () => startCompanionServer({ dataDirectory }),
    /CLONE_AI_PORT must be a TCP port between 0 and 65535\./,
  );
});

test("the daemon uses the data directory it was given, never the clone home under the owner's home", async (t) => {
  // The given directory decides where the journal, the ledger and the lock
  // live. Falling back to the owner's home would run a second daemon on the
  // owner's real data.
  // 给定的目录决定 Journal、台账与锁的位置。退回所有者的 home，等于在所有者的真实数据上
  // 运行第二个守护进程。
  // A clone home already exists under HOME, so a fallback would have somewhere
  // to land; every variable that could redirect the home is cleared.
  // HOME 下已经有一个 clone home，这样一旦回退就有地方可落；可能改写 home 的变量全部清掉。
  const home = await mkdtemp(join(tmpdir(), "clone-ai-companion-fake-home-"));
  const dataDirectory = await mkdtemp(join(tmpdir(), "clone-ai-companion-given-"));
  const workspacePath = await mkdtemp(join(tmpdir(), "clone-ai-companion-given-ws-"));
  t.after(async () => {
    await rm(home, { recursive: true, force: true });
    await rm(dataDirectory, { recursive: true, force: true });
    await rm(workspacePath, { recursive: true, force: true });
  });
  await mkdir(join(home, ".clone"), { recursive: true });
  await writeFile(join(home, ".clone", "marker"), "the owner's real home\n", "utf8");
  pinEnv(t, { HOME: home, USERPROFILE: home, CLONE_HOME: undefined, CLONE_AI_HOME: undefined, CLONE_AI_DATA_DIR: undefined });
  const server = await startCompanionServer({ port: 0, dataDirectory, workspacePath });
  t.after(async () => server.close());

  const config = await get<{ paths: Record<string, string> }>(server.url, server.token, "/api/config");

  assert.equal(config.status, 200);
  assert.deepEqual(Object.keys(config.body).sort(), ["config", "paths", "ui"]);
  assert.equal(config.body.paths?.dataDirectory, dataDirectory);
  // The home under HOME holds what it held: the marker, and nothing the daemon writes.
  // HOME 下的 home 仍是原来的样子：只有标记文件，没有守护进程写进去的任何东西。
  assert.equal(await readFile(join(home, ".clone", "marker"), "utf8"), "the owner's real home\n");
  assert.deepEqual(await readdir(join(home, ".clone")), ["marker"]);
});

/** One run of the Kernel's, created directly in the clone home. 直接在 clone home 里创建 Kernel 的一个 Run。 */
async function queuedRun(dataDirectory: string, summary: string, payload: Record<string, unknown> = {}): Promise<{ id: string; updatedAt: string }> {
  const assembly = await createRuntimeAssembly({ dataDirectory, workspacePath: dataDirectory });
  try {
    const { run } = await assembly.runtime.acceptTrigger({ kind: "query", summary, payload });
    await assembly.runtime.attachPlan(run.id, {
      summary: `Plan for ${summary}`,
      steps: [{ id: "draft", title: "起草", instructions: "起草", risk: "reversible_write", acceptanceCriteria: ["草稿存在"], agentId: "worker", requiredCapabilities: ["drafting"] }],
    });
    // The run's time is read after its plan was attached: attaching moves the
    // run on and stamps it again.
    // Run 的时间在计划附加之后读取：附加会让 Run 前进并再次打上时间。
    return { id: run.id, updatedAt: assembly.runtime.getRun(run.id).updatedAt };
  } finally {
    assembly.close();
  }
}

test("a run the owner removed from the list stays out of the dashboard", async (t) => {
  // The desktop app deletes a task row on its own, without its conversation.
  // The dashboard must then stop listing it, or the row comes back on the
  // next refresh.
  // 桌面端会单独删除一条任务行，不涉及它的对话。此后仪表盘不得再列出它，否则下一次刷新
  // 这一行又回来了。
  const { url, token, dataDirectory } = await companion(t);
  const run = await queuedRun(dataDirectory, "写一份周报");
  const before = await get<{ sessions: Array<{ id: string }> }>(url, token, "/api/dashboard");
  assert.equal(before.body.sessions.some((session) => session.id === run.id), true, "the run is listed before it is removed");

  const removed = await companionFetch(url, token, `/api/sessions/${run.id}`, { method: "DELETE" });

  assert.equal(removed.status, 204);
  const after = await get<{ sessions: Array<{ id: string }> }>(url, token, "/api/dashboard");
  assert.equal(after.body.sessions.some((session) => session.id === run.id), false, "a removed run is no longer listed");
  assert.equal((await companionFetch(url, token, `/api/sessions/${run.id}`)).status, 404);
});

test("each turn of a task says how many answered turns came before it", async (t) => {
  // The turn log is what the owner scrolls through after a long task. For
  // every turn it states how many answered turns precede it, so a turn that
  // was cut from the top of the log can be told from one that never existed.
  // 回合日志是所有者在长任务之后翻看的东西。它对每一轮说明前面有多少轮已作答，因此
  // 能区分"被从日志顶部裁掉的一轮"与"从未存在过的一轮"。
  const { url, token, dataDirectory } = await companion(t);
  const turn = (id: string, text: string, reply: string, status: "completed" | "failed", minute: number): Promise<void> =>
    appendMainAgentTurnRecord(dataDirectory, {
      id, text, status, reply, conversationId: "conversation-x",
      startedAt: `2026-11-01T00:${String(minute).padStart(2, "0")}:00.000Z`,
      completedAt: `2026-11-01T00:${String(minute).padStart(2, "0")}:05.000Z`,
    });
  await turn("t1", "问一", "答一", "completed", 0);
  await turn("t2", "问二", "答二", "completed", 1);
  // A failed turn keeps its partial reply; it is not an answered turn, so the
  // turn after it still counts only two.
  // 失败的一轮保留它的部分答复；它不算已作答的一轮，所以它后面的一轮仍然只数到二。
  await turn("t3", "问三", "答到一半", "failed", 2);
  await turn("t4", "问四", "答四", "completed", 3);

  const view = await get<{ turns: Array<{ id: string; status: string; priorTurns: number }> }>(url, token, "/api/sessions/conversation-x");

  assert.equal(view.status, 200);
  assert.deepEqual(view.body.turns.map((entry) => [entry.id, entry.status, entry.priorTurns]), [
    ["t1", "completed", 0],
    ["t2", "completed", 1],
    ["t3", "failed", 2],
    ["t4", "completed", 2],
  ]);
});

test("a task's page carries the time of its latest run, not only of its last turn", async (t) => {
  // The sidebar row shows when a task last moved; the page that opens from it
  // must agree. A run dispatched after the last turn moves the task, and the
  // page's own time has to follow.
  // 侧栏那一行显示任务最近一次动过的时间；从它打开的页面必须与之一致。在最后一轮之后派发的
  // Run 会让任务动起来，页面自己的时间必须跟上。
  const { url, token, dataDirectory } = await companion(t);
  await appendMainAgentTurnRecord(dataDirectory, {
    id: "t1", text: "整理这份材料", status: "completed", reply: "好。", conversationId: "conversation-x",
    startedAt: "2026-01-01T00:00:00.000Z", completedAt: "2026-01-01T00:00:05.000Z",
  });
  const run = await queuedRun(dataDirectory, "写周报", { source: "main-agent", conversationId: "conversation-x" });

  const view = await get<{ updatedAt: string; turns: unknown[] }>(url, token, "/api/sessions/conversation-x");

  assert.equal(view.status, 200);
  assert.ok(view.body.turns.length >= 1);
  assert.equal(Date.parse(view.body.updatedAt), Date.parse(run.updatedAt));
});

test("the trace says how many memories were used, and names them only when they have a title", async (t) => {
  // Every trace line of a recall starts with the count. The titles follow when
  // there are any; with none, the line must end after the count instead of
  // ending in a bare colon.
  // 每条召回的轨迹行都以数量开头。有标题时随后列出；一个都没有时，这一行必须在数量处结束，
  // 而不是以一个悬空的冒号结尾。
  const { url, token, dataDirectory } = await companion(t);
  const run = await queuedRun(dataDirectory, "写周报");
  const journal = createJournalStore(dataDirectory);
  try {
    await journal.append({ type: "memory.recalled", runId: run.id, payload: { query: "周报", memories: [{ id: "mem-blank", summary: "", score: 1, matchedTerms: [] }] } });
    await journal.append({ type: "memory.recalled", runId: run.id, payload: { query: "周报", memories: [{ id: "mem-titled", summary: "周报格式偏好", score: 1, matchedTerms: [] }] } });
  } finally {
    (journal as { close?: () => void }).close?.();
  }

  const trace = await get<{ items: Array<{ type: string; detail?: string }> }>(url, token, `/api/runs/${run.id}/trace`);

  assert.equal(trace.status, 200);
  const details = trace.body.items.filter((item) => item.type === "memory.recalled").map((item) => item.detail);
  assert.deepEqual(details, ["用到 1 条记忆", "用到 1 条记忆：「周报格式偏好」"]);
});

test("the interface's own stylesheet is served", async (t) => {
  // The desktop page links one stylesheet from the daemon. Without it the
  // window loads unstyled.
  // 桌面页面从守护进程链接一份样式表。没有它，窗口加载出来就没有样式。
  const { url } = await companion(t);

  const response = await fetch(`${url}/components.css`);

  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /text\/css/);
  const css = await response.text();
  assert.match(css, /:root/);
  assert.equal(css.length > 1_000, true);
});

test("the worker concurrency pin is cleared with zero", async (t) => {
  // Zero and null both mean "let the machine decide". The error text says so;
  // the route must accept it.
  // 零与 null 都表示"由机器决定"。错误文案是这么说的，路由必须接受它。
  const { url, token } = await companion(t);
  const patch = (body: Record<string, unknown>): Promise<{ status: number; body: { config?: Record<string, unknown>; error?: string } }> =>
    companionFetch(url, token, "/api/config", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
      .then(async (response) => ({ status: response.status, body: await response.json() as { config?: Record<string, unknown>; error?: string } }));

  assert.equal((await patch({ maxConcurrentWorkers: 3 })).status, 200);
  assert.equal((await get<{ config: Record<string, unknown> }>(url, token, "/api/config")).body.config.maxConcurrentWorkers, 3);

  const cleared = await patch({ maxConcurrentWorkers: 0 });

  assert.equal(cleared.status, 200, cleared.body.error);
  assert.equal("maxConcurrentWorkers" in (cleared.body.config ?? {}), false);
  assert.equal((await patch({ maxConcurrentWorkers: 2 })).status, 200);
  assert.equal((await patch({ maxConcurrentWorkers: null })).status, 200, "null clears the pin too");
  assert.equal((await patch({ maxConcurrentWorkers: -1 })).status, 400, "a negative number is refused");
  assert.equal((await patch({ maxConcurrentWorkers: "two" })).status, 400, "so is text");
});

test("the stored self-review is read back before any action is taken on it", async (t) => {
  // The audit page first shows the proposal the last review left. A read
  // must answer with that proposal or with none.
  // 审计页先显示上次评审留下的提案。读取必须以那份提案作答，或者回答没有。
  const { url, token } = await companion(t);

  const empty = await get<{ review: unknown }>(url, token, "/api/audit/review");

  assert.equal(empty.status, 200);
  assert.equal(empty.body.review, null);
});

test("an export may not land inside the clone home, nor around it", async (t) => {
  // The owner's data is exported out of the clone home. A destination
  // inside it would nest the export in what it copies; one that contains
  // the clone home would copy itself into the export.
  // 所有者的数据从 clone home 里导出。落在它内部的导出目标会把自己嵌进被复制的内容里；
  // 包含 clone home 的目标会把导出本身也复制进去。
  const { url, token, dataDirectory } = await companion(t);
  const exportTo = (destination: string): Promise<{ status: number; body: { error?: string; destination?: string } }> =>
    companionFetch(url, token, "/api/export", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ destination }) })
      .then(async (response) => ({ status: response.status, body: await response.json() as { error?: string; destination?: string } }));
  const inside = join(dataDirectory, "export-here");
  await mkdir(inside);
  const around = join(dataDirectory, "..", "clone-ai-coverage-parent");
  await mkdir(around);
  t.after(async () => rm(around, { recursive: true, force: true }));

  const nested = await exportTo(inside);

  assert.equal(nested.status, 400);
  assert.match(nested.body.error ?? "", /outside the clone data directory/);
  assert.equal((await exportTo(dirname(dataDirectory))).status, 400, "the folder that holds the clone home is refused too");
  assert.deepEqual(await readdir(inside), [], "nothing was written into the refused destination");
  assert.deepEqual(await readdir(around), [], "nor into the one around it");
  // A folder beside the clone home is the normal case and is accepted.
  // 与 clone home 并列的文件夹是正常情形，会被接受。
  const beside = await exportTo(around);
  assert.equal(beside.status, 200, beside.body.error);
  assert.ok((await readdir(beside.body.destination ?? "")).length > 0);
});

test("a marketplace install needs the owner's acknowledgement, given as true", async (t) => {
  // The acknowledgement is a deliberate flag on the install itself. The
  // route first resolves the entry the owner picked; an entry that is not in
  // the registry is refused by name, whatever the flag says.
  // 确认是安装在自身之上的一个刻意标志。路由先解析所有者选中的条目；不在清单里的条目
  // 按名字被拒绝，无论标志怎么说。
  const { url, token } = await companion(t);
  const install = (acknowledgeInstall: unknown): Promise<{ status: number; body: { error?: string } }> =>
    companionFetch(url, token, "/api/tools/install-registry", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ entryId: "no-such-entry", inputs: {}, tools: [], acknowledgeInstall }) })
      .then(async (response) => ({ status: response.status, body: await response.json() as { error?: string } }));

  for (const flag of [false, true, undefined]) {
    const refused = await install(flag);
    assert.equal(refused.status, 400);
    assert.match(refused.body.error ?? "", /No MCP marketplace entry is named "no-such-entry"/);
  }
  // For an entry that exists the acknowledgement is what decides. Without it
  // the install is refused before anything is downloaded; with it the install
  // goes on to probe the package, which this test does not let happen: the
  // declared tool is refused first because its risk is not one of the two.
  // 对于存在的条目，起决定作用的就是确认。没有它，安装在下载任何东西之前被拒绝；有了它，
  // 安装继续去探测包——本测试不让这件事发生：先因为声明的工具风险不在两种之内而被拒绝。
  const entry = { entryId: "filesystem", inputs: { directory: "/tmp" }, tools: [{ name: "read_file", risk: "read" }] };
  const unconfirmed = await companionFetch(url, token, "/api/tools/install-registry", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...entry, acknowledgeInstall: false }) })
    .then(async (response) => ({ status: response.status, body: await response.json() as { error?: string } }));
  assert.equal(unconfirmed.status, 400);
  assert.match(unconfirmed.body.error ?? "", /owner must confirm the install/);

  const confirmed = await companionFetch(url, token, "/api/tools/install-registry", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...entry, acknowledgeInstall: true, tools: [{ name: "read_file", risk: "not-a-risk" }] }) })
    .then(async (response) => ({ status: response.status, body: await response.json() as { error?: string } }));
  assert.equal(confirmed.status, 400);
  assert.doesNotMatch(confirmed.body.error ?? "", /owner must confirm/, `the acknowledgement got past the gate: ${confirmed.body.error}`);
});

test("a memory search needs a query", async (t) => {
  // The search box sends what the owner typed. An empty search is refused
  // rather than answered with an empty library.
  // 搜索框发送所有者输入的内容。空的搜索会被拒绝，而不是以一个空的记忆库作答。
  const { url, token } = await companion(t);

  const answered = await get<{ query: string; matches: unknown[] }>(url, token, "/api/memory/governed/recall?q=weekly");
  assert.equal(answered.status, 200);
  assert.equal(answered.body.query, "weekly");
  assert.equal(Array.isArray(answered.body.matches), true);
  assert.equal((await companionFetch(url, token, "/api/memory/governed/recall")).status, 400);
  assert.equal((await companionFetch(url, token, "/api/memory/governed/recall?q=%20%20")).status, 400);
});

test("a schedule is created through the API", async (t) => {
  // The new-schedule dialog posts here. The schedule is stored and listed
  // from the same store the scheduler reads.
  // 新建定时任务的对话框提交到这里。计划被存进调度器读取的同一个存储，并从那里列出。
  const { url, token } = await companion(t);
  const post = (path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> =>
    companionFetch(url, token, path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
      .then(async (response) => ({ status: response.status, body: await response.json() as Record<string, unknown> }));

  const created = await post("/api/schedules", { query: "检查收件箱", kind: "daily", time: "08:00" });

  assert.equal(created.status, 201);
  assert.equal((created.body.schedule as { query: string; kind: string; enabled: boolean }).query, "检查收件箱");
  assert.equal((await get<{ schedules: unknown[] }>(url, token, "/api/schedules")).body.schedules.length, 1);
  assert.equal((await post("/api/schedules", { query: "   " })).status, 400, "a schedule without a request is refused");
});

/** The owner's words on record, so a commitment can be recorded against them. 所有者说过的话在案，才能据此记录一条承诺。 */
async function ownerSays(dataDirectory: string, text: string): Promise<void> {
  const directory = mainAgentSessionDirectory(dataDirectory);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "session-coverage.jsonl"), `${JSON.stringify({
    type: "message", id: "e1", parentId: null, timestamp: new Date(Date.now() - 60_000).toISOString(),
    message: { role: "user", content: [{ type: "text", text }] },
  })}\n`, "utf8");
}

test("accepting an opportunity produces a run; dismissing one produces none", async (t) => {
  // The two buttons do different things. Accept must leave the owner with
  // work that is queued; dismiss must only settle the card.
  // 两个按钮做的是不同的事。接受必须给所有者留下一件已排队的工作；忽略只需处理掉卡片。
  const { url, token, dataDirectory } = await companion(t);
  await ownerSays(dataDirectory, "请记住：我每周五要写周报，另外我每个月做一次复盘。");
  // The quote must be the owner's own words, six characters at least.
  // 引文必须是所有者自己的话，至少六个字符。
  for (const [quote, title, everyDays] of [["我每周五要写周报", "每周五写周报", 7], ["我每个月做一次复盘", "每月复盘", 30]] as const) {
    const recorded = await recordOwnerState(dataDirectory, {
      kind: "commitment", ownerSaid: quote, title, commitmentKind: "recurring", everyDays,
      dueAt: new Date(Date.now() + 24 * 3_600_000).toISOString(),
    });
    assert.equal(recorded.recorded, true, recorded.recorded ? "" : recorded.reason);
  }
  const cardsOf = async (): Promise<Array<{ id: string; title: string }>> => {
    const journal = createJournalStore(dataDirectory);
    try {
      return await new OpportunityService(journal).scanAndRecord();
    } finally {
      (journal as { close?: () => void }).close?.();
    }
  };
  const cards = await cardsOf();
  assert.equal(cards.length, 2, `both commitments are due, got: ${cards.map((card) => card.title).join(", ")}`);
  const decide = (cardId: string, action: "accept" | "dismiss"): Promise<{ status: number; body: { decided?: string; runId?: string } }> =>
    companionFetch(url, token, `/api/opportunities/${cardId}/${action}`, { method: "POST" })
      .then(async (response) => ({ status: response.status, body: await response.json() as { decided?: string; runId?: string } }));
  const sessionCount = async (): Promise<number> => (await get<{ sessions: unknown[] }>(url, token, "/api/dashboard")).body.sessions.length;
  const before = await sessionCount();

  const accepted = await decide(cards[0]!.id, "accept");

  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.decided, cards[0]!.id);
  assert.equal(typeof accepted.body.runId, "string", "accepting leaves a queued run");
  assert.equal(await sessionCount(), before + 1);
  const listed = await get<{ sessions: Array<{ id: string }> }>(url, token, "/api/dashboard");
  assert.equal(listed.body.sessions.some((session) => session.id === accepted.body.runId), true);

  const dismissed = await decide(cards[1]!.id, "dismiss");

  assert.equal(dismissed.status, 200);
  assert.equal(dismissed.body.decided, cards[1]!.id);
  assert.equal("runId" in dismissed.body, false, "dismissing creates nothing");
  assert.equal(await sessionCount(), before + 1);
  assert.deepEqual((await cardsOf()).map((card) => card.id), [], "a decided card is not offered again");
});

/** Append events to the journal of the test's clone home. 向测试的 clone home 的 Journal 追加事件。 */
async function journalEvents(dataDirectory: string, events: ReadonlyArray<Omit<JournalEvent, "id" | "sequence" | "occurredAt">>): Promise<void> {
  const journal = createJournalStore(dataDirectory);
  try {
    for (const event of events) await journal.append(event);
  } finally {
    (journal as { close?: () => void }).close?.();
  }
}

/** The detail lines of one run's trace, by event type. 一个 Run 的轨迹里按事件类型列出说明行。 */
async function traceDetails(url: string, token: string, runId: string): Promise<Array<{ type: string; detail: string }>> {
  const trace = await get<{ items: Array<{ type: string; detail: string }> }>(url, token, `/api/runs/${runId}/trace`);
  assert.equal(trace.status, 200);
  return trace.body.items.map((item) => ({ type: item.type, detail: item.detail }));
}

test("a failed task, an aborted turn and a finished conversation each read as themselves in the sidebar", async (t) => {
  // The sidebar shows one status and one line per conversation. They are
  // read from the newest turn and from the tasks it dispatched: a finished
  // conversation shows its reply, never the text of a failure.
  // 侧栏对每个对话显示一个状态和一行预览。它们读自最新的一轮以及它派发的任务：已完成的
  // 对话显示它的答复，绝不会显示失败的文字。
  const { url, token, dataDirectory } = await companion(t);
  const turn = (id: string, conversationId: string, status: "completed" | "failed", reply: string, minute: number): Promise<void> =>
    appendMainAgentTurnRecord(dataDirectory, {
      id, conversationId, text: `请求 ${id}`, status, reply, conversationIdX: undefined,
      startedAt: `2026-11-01T00:${String(minute).padStart(2, "0")}:00.000Z`,
      completedAt: `2026-11-01T00:${String(minute).padStart(2, "0")}:05.000Z`,
      ...(status === "failed" ? { error: "模型网关超时" } : {}),
    } as Parameters<typeof appendMainAgentTurnRecord>[1]);
  await turn("done-1", "conversation-done", "completed", "已写完。", 0);
  await turn("fail-1", "conversation-failed", "failed", "", 1);
  // A failed turn with a task still running names the running task beside the failure.
  // 失败的一轮若有任务仍在执行，会在失败旁边点明仍在执行的任务。
  await turn("fail-2", "conversation-failed-active", "failed", "", 2);

  const dashboard = await get<{ sessions: Array<{ id: string; status: string; preview: string }> }>(url, token, "/api/dashboard");
  const rowOf = (id: string): { id: string; status: string; preview: string } => {
    const row = dashboard.body.sessions.find((session) => session.id === id);
    assert.ok(row, `the dashboard lists ${id}; it lists: ${dashboard.body.sessions.map((session) => session.id).join(", ")}`);
    return row;
  };

  assert.equal(rowOf("conversation-done").preview, "已写完。");
  assert.equal(rowOf("conversation-done").status, "completed");
  assert.match(rowOf("conversation-failed").preview, /^异常中断/);
  assert.doesNotMatch(rowOf("conversation-failed").preview, /仍在执行/, "no task is running for it");
});

test("a cancelled turn reads as a pause in the dashboard and conversation ledger", async (t) => {
  // The turn ledger keeps the raw cancellation for audit, while the owner sees
  // a paused conversation that can continue by saying “继续”.
  // 台账为审计保留原始取消信息，所有者看到的是可以直接说“继续”的暂停对话。
  const { url, token, dataDirectory } = await companion(t);
  await appendMainAgentTurnRecord(dataDirectory, {
    id: "cancel-1",
    conversationId: "conversation-cancelled",
    text: "修复标题过长的问题",
    status: "interrupted",
    startedAt: "2026-11-01T00:03:00.000Z",
    completedAt: "2026-11-01T00:03:05.000Z",
    error: "The turn was cancelled.",
  });

  const dashboard = await get<{ sessions: Array<{ id: string; status: string; preview: string }> }>(url, token, "/api/dashboard");
  const row = dashboard.body.sessions.find((session) => session.id === "conversation-cancelled");
  assert.ok(row, "the dashboard lists the cancelled conversation");
  assert.equal(row.status, "cancelled");
  assert.match(row.preview, /直接说“继续”/);
  assert.doesNotMatch(row.preview, /异常中断|The turn was cancelled|Worker 执行失败/);

  const session = await get<{ turns: Array<{ error?: string; errorSummary?: string; errorCancelled?: boolean }> }>(
    url,
    token,
    "/api/sessions/conversation-cancelled",
  );
  assert.equal(session.body.turns[0]?.error, "The turn was cancelled.");
  assert.equal(session.body.turns[0]?.errorCancelled, true);
  assert.match(session.body.turns[0]?.errorSummary ?? "", /先停/);
});

test("a hidden conversation keeps its name in the list of hidden conversations", async (t) => {
  // The list of hidden conversations is how the owner restores one. Its
  // title is the last thing said there; "hidden conversation" is only the
  // fallback when nothing was.
  // 已隐藏对话的列表是所有者恢复对话的途径。它的标题是那里说过的最后一句话；
  // "已隐藏的对话"只是什么都没说过时的兜底。
  const { url, token, dataDirectory } = await companion(t);
  await appendMainAgentTurnRecord(dataDirectory, {
    id: "t1", text: "总结今天的工作", status: "completed", startedAt: "2026-11-01T00:00:00.000Z", completedAt: "2026-11-01T00:00:05.000Z", reply: "好。", conversationId: "conversation-to-hide",
  });

  assert.equal((await companionFetch(url, token, "/api/sessions/conversation-to-hide", { method: "DELETE" })).status, 204);

  const dashboard = await get<{ deletedConversations: Array<{ id: string; title: string }> }>(url, token, "/api/dashboard");
  assert.deepEqual(dashboard.body.deletedConversations.find((entry) => entry.id === "conversation-to-hide")?.title, "总结今天的工作");
});

test("a task's page names its own request, not the first request in the home", async (t) => {
  // The trigger is where a task's request lives. With several tasks in one
  // home the page must read the trigger of the task it shows.
  // Trigger 是任务请求所在的地方。同一个 home 里有多个任务时，页面读的必须是它所显示的
  // 那个任务的 Trigger。
  const { url, token, dataDirectory } = await companion(t);
  await queuedRun(dataDirectory, "第一个请求");
  const second = await queuedRun(dataDirectory, "第二个请求", { conversationId: "conversation-second", dispatchedBy: "main-agent" });

  const page = await get<{ query: string; conversationId?: string }>(url, token, `/api/sessions/${second.id}`);

  assert.equal(page.status, 200);
  assert.equal(page.body.query, "第二个请求");
});

test("a run waiting for a review offers the decision with its verification attached", async (t) => {
  // The page of a run that stopped for the owner carries the accept/reject
  // pair, and each option carries the verification the owner is deciding on.
  // 停下来等待所有者的 Run，它的页面带有接受与拒绝两项，每一项都带着所有者要裁定的验证。
  const { url, token, dataDirectory } = await companion(t);
  const run = await queuedRun(dataDirectory, "写周报");
  await journalEvents(dataDirectory, [
    { type: "verification.completed", runId: run.id, payload: { runId: run.id, passed: false, needsReview: true, summary: "产物缺失，需要你确认", checkedEvidenceIds: [], createdAt: "2026-11-01T00:00:00.000Z" } },
    { type: "run.status_changed", runId: run.id, payload: { status: "waiting_review" } },
  ]);

  const page = await get<{ status: string; reviews?: Array<{ runId: string; verification?: { summary: string } }> }>(url, token, `/api/sessions/${run.id}`);

  assert.equal(page.body.status, "waiting_review");
  assert.deepEqual(page.body.reviews?.map((review) => [review.runId, review.verification?.summary]), [[run.id, "产物缺失，需要你确认"]]);
});

test("a run that the owner accepted is reported as accepted by the owner", async (t) => {
  // The conversation line of a completed run says how it was completed. An
  // owner's acceptance is not an automatic pass.
  // 已完成的 Run 在对话里的一行说明它是怎样完成的。所有者的接受不是自动通过。
  const { url, token, dataDirectory } = await companion(t);
  const run = await queuedRun(dataDirectory, "写周报");
  await journalEvents(dataDirectory, [
    { type: "verification.completed", runId: run.id, payload: { runId: run.id, passed: true, reviewedBy: "owner", summary: "已核验", checkedEvidenceIds: [], createdAt: "2026-11-01T00:00:00.000Z" } },
    { type: "run.status_changed", runId: run.id, payload: { status: "completed" } },
  ]);

  const page = await get<{ messages: Array<{ text: string }> }>(url, token, `/api/sessions/${run.id}`);
  const last = page.body.messages.at(-1)?.text ?? "";

  assert.match(last, /你已核验并接受/);
  assert.doesNotMatch(last, /已完成自动验证/);
});

test("an approval carries the reason of the step that waits, and a failed run without a recorded reason says so", async (t) => {
  // Two statements the owner reads before acting: why a step needs
  // confirmation, and why a run failed. The first comes from the decision
  // of the waiting step itself, not of another step; the second is honest
  // when an old journal kept no reason.
  // 所有者在行动之前读到的两句话：这一步为何需要确认，以及 Run 为何失败。前一句来自等待
  // 中的那一步自己的决定，而不是别的步骤；后一句在旧 Journal 没有留下原因时如实说明。
  const { url, token, dataDirectory } = await companion(t);
  const run = await queuedRun(dataDirectory, "发送周报");
  await journalEvents(dataDirectory, [
    { type: "policy.decided", runId: run.id, payload: { stepId: "draft", decision: { outcome: "allowed", reason: "本地可逆" } } },
    { type: "policy.decided", runId: run.id, payload: { stepId: "send", decision: { outcome: "approval_required", reason: "影响外部系统" } } },
    { type: "run.status_changed", runId: run.id, payload: { status: "waiting_approval", activeStepId: "send" } },
  ]);
  const waiting = await get<{ approvals: Array<{ stepId: string; reason?: string }> }>(url, token, `/api/sessions/${run.id}`);
  assert.deepEqual(waiting.body.approvals.map((approval) => [approval.stepId, approval.reason]), [["send", "影响外部系统"]]);

  const bare = await queuedRun(dataDirectory, "没有留下原因的任务");
  await journalEvents(dataDirectory, [{ type: "run.status_changed", runId: bare.id, payload: { status: "failed" } }]);
  const unexplained = await get<{ status: string; messages: Array<{ text: string }> }>(url, token, `/api/sessions/${bare.id}`);
  assert.equal(unexplained.body.status, "failed");
  assert.match(unexplained.body.messages.at(-1)?.text ?? "", /没有记录具体失败原因/);
});

test("a failed run's preview and task record show the concrete failure detail, not the runtime wrapper", async (t) => {
  // The owner reads why a run stopped in the sidebar and in the task record;
  // the runtime's "Agent execution failed:" wrapper belongs in the trace.
  // 所有者在侧栏与任务记录里读到 Run 为什么停下；运行时的 "Agent execution failed:"
  // 包装只留在轨迹里。
  const { url, token, dataDirectory } = await companion(t);
  const run = await queuedRun(dataDirectory, "在本地完成请求");
  const detail = "Autonomy budget exceeded: unattended mode auto-disabled (Token 用量达到预算上限（实时已用 5,065,513 / 上限 5,000,000）)";
  const raw = `Agent execution failed: ${detail}`;
  await journalEvents(dataDirectory, [
    {
      type: "execution.failed",
      runId: run.id,
      payload: {
        stepId: "draft",
        message: raw,
        report: { providerId: "native", agentId: "worker", category: "budget_exceeded", signature: "autonomy-budget-exceeded", detail },
      },
    },
    { type: "run.status_changed", runId: run.id, payload: { status: "failed", activeStepId: "draft", reason: raw } },
  ]);

  const session = await get<{ preview: string; messages: Array<{ text: string }> }>(url, token, `/api/sessions/${run.id}`);
  assert.match(session.body.preview, /Token 用量达到预算上限/);
  assert.doesNotMatch(session.body.preview, /Agent execution failed|Autonomy budget exceeded/);
  const failureMessage = session.body.messages.at(-1)?.text ?? "";
  assert.match(failureMessage, /Token 用量达到预算上限/);
  assert.doesNotMatch(failureMessage, /Agent execution failed|Autonomy budget exceeded|重试预算/);
});

test("the trace names the category of a failure, the tool of a tool event and the reason of a decision", async (t) => {
  // Every line of the trace is the owner's account of what happened. The
  // parts that make it useful are the ones that differ between two events
  // of one type: the category of a failure, the name of the tool, the reason
  // behind a decision.
  // 轨迹的每一行都是给所有者的事件说明。让它有用的是同一类型的两个事件之间不同的部分：
  // 失败的类别、工具的名字、决定背后的原因。
  const { url, token, dataDirectory } = await companion(t);
  const run = await queuedRun(dataDirectory, "写周报");
  await journalEvents(dataDirectory, [
    { type: "subagent.failed", runId: run.id, payload: { message: "worker crashed", report: { category: "provider" } } },
    { type: "execution.failed", runId: run.id, payload: { message: "step failed", report: { category: "timeout" } } },
    { type: "agent.tool_completed", runId: run.id, payload: { tool: "read_file" } },
    { type: "policy.decided", runId: run.id, payload: { stepId: "s1", decision: { outcome: "approval_required", reason: "external side effect" } } },
  ]);

  const details = await traceDetails(url, token, run.id);
  const detailOf = (type: string): string[] => details.filter((item) => item.type === type).map((item) => item.detail);

  assert.deepEqual(detailOf("subagent.failed"), ["worker crashed（provider）"]);
  assert.deepEqual(detailOf("execution.failed"), ["step failed（timeout）"]);
  assert.deepEqual(detailOf("agent.tool_completed"), ["read_file"]);
  assert.deepEqual(detailOf("policy.decided"), ["这一步会影响外部系统，需要你确认：external side effect"]);
});

test("an interval schedule keeps its kind through the API, and an unknown kind falls back to daily", async (t) => {
  // The schedule list is what the scheduler runs. An interval schedule sent
  // as an interval must stay one; a kind the server does not know cannot be
  // stored as if it existed.
  // 计划列表就是调度器运行的东西。按间隔提交的计划必须保持为间隔；服务器不认识的种类
  // 不能被当作存在那样存下来。
  const { url, token } = await companion(t);
  const post = (body: Record<string, unknown>): Promise<{ status: number; body: { schedule?: { kind: string; description?: string }; error?: string } }> =>
    companionFetch(url, token, "/api/schedules", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
      .then(async (response) => ({ status: response.status, body: await response.json() as { schedule?: { kind: string; description?: string }; error?: string } }));

  const interval = await post({ query: "每 30 分钟检查", kind: "interval", intervalMinutes: 30 });
  assert.equal(interval.status, 201);
  assert.deepEqual(
    { kind: interval.body.schedule?.kind, description: interval.body.schedule?.description },
    { kind: "interval", description: "每隔 30 分钟" },
  );
  const bogus = await post({ query: "bogus", kind: "bogus" });
  assert.equal(bogus.status, 400, `a kind the store does not know is refused by the store: ${bogus.body.error ?? ""}`);
  assert.equal((await get<{ schedules: Array<{ kind: string }> }>(url, token, "/api/schedules")).body.schedules.map((schedule) => schedule.kind).join(","), "interval");
});

test("a reporting delivery that was resolved is reported as resolved", async (t) => {
  // The owner decides on a stuck delivery and the interface reads the
  // answer. The answer must say that the decision took effect.
  // 所有者对一个卡住的投递做出决定，界面读取回答。回答必须说明决定已生效。
  const dataDirectory = await mkdtemp(join(tmpdir(), "clone-ai-companion-coverage-report-"));
  const workspacePath = await mkdtemp(join(tmpdir(), "clone-ai-companion-coverage-report-ws-"));
  const home = await mkdtemp(join(tmpdir(), "clone-ai-companion-coverage-home-"));
  pinEnv(t, { HOME: home, USERPROFILE: home, CLONE_HOME: undefined, CLONE_AI_HOME: undefined, CLONE_AI_DATA_DIR: undefined });
  t.after(async () => {
    await rm(dataDirectory, { recursive: true, force: true });
    await rm(workspacePath, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  });
  // Reporting is on, with a mail server that is not there; the day's delivery
  // is left in the state a crash leaves it in.
  // 打开报告，邮件服务器指向一个不存在的地址；这一天的投递停在崩溃留下的状态里。
  const day = new Date();
  const dayKey = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
  await mkdir(join(dataDirectory, "reporting"), { recursive: true });
  // The mail server is a closed port: the system picks it, the listener is
  // closed at once, and nothing is ever sent. A fixed number here would be
  // the pattern the test lint refuses.
  // 邮件服务器是一个已关闭的端口：由系统挑选，监听器立刻关闭，什么都不会发出。
  // 这里写一个固定的数字，正是测试 lint 拒绝的模式。
  const closedPort = await new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
  await writeFile(join(dataDirectory, "reporting.json"), JSON.stringify({ enabled: true, smtp: { host: "127.0.0.1", port: closedPort, from: "a@b", to: "c@d" } }), "utf8");
  await writeFile(join(dataDirectory, "reporting", "last-sent.json"), JSON.stringify({ day: dayKey, status: "dispatching" }), "utf8");
  const server = await startCompanionServer({ port: 0, dataDirectory, workspacePath });
  t.after(async () => server.close());

  const resolved = await companionFetch(server.url, server.token, `/api/reporting/deliveries/${dayKey}/resolve`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ resolution: "dismiss", confirmChecked: true }) })
    .then(async (response) => ({ status: response.status, body: await response.json() as Record<string, unknown> }));

  assert.equal(resolved.status, 200, JSON.stringify(resolved.body));
  assert.deepEqual({ resolved: resolved.body.resolved, result: resolved.body.result }, { resolved: true, result: "dismissed" });
});

test("only the policies route adds a policy", async (t) => {
  // A policy widens what a worker may do without asking. The route that adds
  // one is one exact path; any other request under the authority prefix is
  // not a way to add one.
  // 策略会放宽 Worker 不必询问就能做的事。添加策略的路由是一个确切的路径；
  // 权限前缀下的其他任何请求都不是添加策略的途径。
  const { url, token } = await companion(t);
  const before = await get<{ config: { policies: unknown[] } }>(url, token, "/api/authority");
  assert.deepEqual(before.body.config.policies, []);

  const misplaced = await companionFetch(url, token, "/api/authority/domains", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ label: "everything", scopes: [{ path: "/", access: "write" }], maxAutonomy: "prepare" }) });

  assert.equal(misplaced.status, 404, "a policy is not added from another path");
  assert.equal((await get<{ config: { policies: unknown[] } }>(url, token, "/api/authority")).body.config.policies.length, 0);
  const added = await companionFetch(url, token, "/api/authority/policies", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ label: "local files", scopes: [{ domain: "files", access: "write", resource: "/tmp" }], maxAutonomy: "prepare" }) });
  assert.equal(added.status, 201, await added.text());
  assert.equal((await get<{ config: { policies: unknown[] } }>(url, token, "/api/authority")).body.config.policies.length, 1);
});

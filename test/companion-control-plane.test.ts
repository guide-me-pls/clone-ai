import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";

import { startCompanionServer, type RunningCompanionServer } from "../src/companion-server.ts";
import { mainAgentLockPath } from "../src/main-agent/prompt-lock.ts";
import { registerActiveTurnInput } from "../src/main-agent/active-turn-input.ts";
import { ScheduleStore } from "../src/scheduling/schedule-store.ts";
import { localDayKey } from "../src/reporting/daily-report-runner.ts";
import { createRuntimeAssembly } from "../src/core/runtime-factory.ts";
import { createScriptedAgentRegistry } from "./fixtures/scripted-adapter.ts";
import { StaticAgentRegistry } from "../src/workers/static-worker-registry.ts";
import { companionFetch } from "./helpers/companion-api.ts";
import { pinEnv } from "./helpers/pinned-env.ts";
import { beginInvocation, invocationLedgerPath } from "../src/audit/invocation-ledger.ts";
import { appendMainAgentTurnRecord } from "../src/main-agent/turn-audit.ts";
import { writeConversationTitle } from "../src/main-agent/conversation-title.ts";
import { createJournalStore, SqliteJournalStore } from "../src/core/sqlite-journal.ts";

async function companion(t: TestContext): Promise<{ url: string; token: string; dataDirectory: string; workspacePath: string }> {
  const dataDirectory = await mkdtemp(join(tmpdir(), "clone-ai-control-"));
  const workspacePath = await mkdtemp(join(tmpdir(), "clone-ai-control-ws-"));
  let server: RunningCompanionServer | undefined;
  t.after(async () => {
    await server?.close();
    await rm(dataDirectory, { recursive: true, force: true });
    await rm(workspacePath, { recursive: true, force: true });
  });
  server = await startCompanionServer({ port: 0, dataDirectory, workspacePath });
  return { url: server.url, token: server.token, dataDirectory, workspacePath };
}

test("health is public; approve without a bearer is 401", async (t) => {
  const { url, token } = await companion(t);

  const health = await fetch(`${url}/api/health`);
  assert.equal(health.status, 200);
  const body = await health.json() as {
    ok: boolean;
    journal: string;
    queue: { inFlight: number; waiting: number; limit: number };
    runs: { byStatus: Record<string, number>; terminalCount: number; averageDurationMs: number | null };
    usage: { records: number; totalTokens: number; firstTokenMs: { samples: number; p50: number | null; p95: number | null } };
    recovery: {
      decisions: number;
      rerun: number;
      reconciled: number;
      blocked: number;
      successRate: number | null;
    };
  };
  assert.equal(body.ok, true);
  assert.equal(body.journal, "ok");
  assert.equal(typeof body.queue.inFlight, "number");
  assert.equal(typeof body.queue.waiting, "number");
  assert.equal(typeof body.queue.limit, "number");
  assert.equal(typeof body.runs.byStatus.completed, "number");
  assert.equal(body.runs.terminalCount, 0);
  assert.equal(body.runs.averageDurationMs, null);
  assert.equal(body.usage.records, 0);
  assert.deepEqual(body.usage.firstTokenMs, { samples: 0, p50: null, p95: null });
  assert.equal(body.recovery.decisions, 0);
  assert.equal(body.recovery.successRate, null);

  const unauthenticated = await fetch(`${url}/api/runs/missing/approve`, { method: "POST" });
  assert.equal(unauthenticated.status, 401);

  const page = await fetch(`${url}/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), new RegExp(`CLONE_AI_TOKEN="${token}"`));
});

test("every stylesheet and script the served page links to is served without a token", async (t) => {
  const { url } = await companion(t);
  const html = await (await fetch(`${url}/`)).text();
  const assets = [...html.matchAll(/(?:href|src)="\.\/([^"]+\.(?:css|js))"/g)].map((match) => match[1] ?? "");
  for (const required of ["tokens.css", "dark-theme.css", "command-palette.css", "slash-menu.css", "workbench.css", "app.js"]) {
    assert.ok(assets.includes(required), `${required} must be linked from the page`);
  }
  for (const asset of assets) {
    const response = await fetch(`${url}/${asset}`);
    assert.equal(response.status, 200, `${asset} must be served`);
    const expectedType = asset.endsWith(".css") ? "text/css" : "text/javascript";
    assert.match(response.headers.get("content-type") ?? "", new RegExp(`^${expectedType}`));
    assert.ok((await response.text()).length > 0, `${asset} must not be empty`);
  }
});

test("mentions API lists workspace files by query and skips generated directories", async (t) => {
  const { url, token, workspacePath } = await companion(t);
  await mkdir(join(workspacePath, "src"), { recursive: true });
  await writeFile(join(workspacePath, "src", "app.ts"), "export const app = 1;\n");
  await writeFile(join(workspacePath, "README.md"), "# demo\n");
  await mkdir(join(workspacePath, "node_modules", "pkg"), { recursive: true });
  await writeFile(join(workspacePath, "node_modules", "pkg", "app.ts"), "skip\n");

  const found = await companionFetch(url, token, "/api/mentions?q=app");
  assert.equal(found.status, 200);
  const body = await found.json() as { mentions: Array<{ path: string; value: string; root: string; rootNote: string }>; roots: Array<{ path: string; note: string }> };
  assert.deepEqual(body.mentions.map((item) => item.path), ["src/app.ts"]);
  assert.equal(body.mentions[0]?.value, "src/app.ts");
  assert.ok(body.roots.some((root) => root.note === "workspace"));
  assert.equal(body.mentions[0]?.rootNote, "workspace");

  const all = await companionFetch(url, token, "/api/mentions");
  const allBody = await all.json() as { mentions: Array<{ path: string }> };
  assert.ok(allBody.mentions.some((item) => item.path === "README.md"));
  assert.ok(allBody.mentions.every((item) => !item.path.startsWith("node_modules/")));

  await mkdir(join(workspacePath, "bulk"), { recursive: true });
  await Promise.all(Array.from({ length: 260 }, (_, index) => writeFile(
    join(workspacePath, "bulk", `file-${String(index + 1).padStart(3, "0")}.txt`),
    "x\n",
  )));
  await writeFile(join(workspacePath, "bulk", "zzzz-TargetThing.ts"), "export const target = true;\n");
  const deep = await companionFetch(url, token, "/api/mentions?q=targetthing");
  assert.equal(deep.status, 200);
  const deepBody = await deep.json() as { mentions: Array<{ path: string }> };
  assert.ok(deepBody.mentions.some((item) => item.path === "bulk/zzzz-TargetThing.ts"));
});

test("mention snapshots read bounded text from allowed roots and refuse escapes", async (t) => {
  pinEnv(t, { CLONE_AI_DOCUMENT_TOOL: undefined });
  const { url, token, workspacePath } = await companion(t);
  await mkdir(join(workspacePath, "src"), { recursive: true });
  await writeFile(join(workspacePath, "src", "app.ts"), "export const app = 1;\n");
  await writeFile(join(workspacePath, "notes.bin"), "\u0000\u0001binary");
  await writeFile(join(workspacePath, "huge.txt"), "a".repeat(1_000_001));
  await writeFile(join(workspacePath, "long.md"), "b".repeat(50_010));
  await writeFile(join(workspacePath, ".gitignore"), "node_modules/\n.DS_Store\n");
  await writeFile(join(workspacePath, "Dockerfile"), "FROM scratch\n");
  const docxFixture = (await readFile(join(process.cwd(), "test", "fixtures", "sample.docx.b64"), "utf8")).trim();
  await writeFile(join(workspacePath, "sample.docx"), Buffer.from(docxFixture, "base64"));
  const scannedFixture = (await readFile(join(process.cwd(), "test", "fixtures", "scanned.pdf.b64"), "utf8")).trim();
  await writeFile(join(workspacePath, "scanned.pdf"), Buffer.from(scannedFixture, "base64"));
  const docFixture = (await readFile(join(process.cwd(), "test", "fixtures", "sample.doc.b64"), "utf8")).trim();
  await writeFile(join(workspacePath, "sample.doc"), Buffer.from(docFixture, "base64"));
  const outside = await mkdtemp(join(tmpdir(), "clone-ai-control-outside-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(join(outside, "secret.txt"), "outside secret\n");
  await symlink(join(outside, "secret.txt"), join(workspacePath, "escape.txt"));

  const root = encodeURIComponent(workspacePath);
  const okResponse = await companionFetch(url, token, `/api/mentions/snapshot?root=${root}&path=src%2Fapp.ts`);
  assert.equal(okResponse.status, 200);
  const okBody = await okResponse.json() as { path: string; name: string; mimeType: string; text: string; bytes: number; truncated: boolean };
  assert.equal(okBody.path, "src/app.ts");
  assert.equal(okBody.name, "app.ts");
  assert.equal(okBody.mimeType, "text/plain");
  assert.equal(okBody.text, "export const app = 1;\n");
  assert.equal(okBody.bytes, Buffer.byteLength("export const app = 1;\n"));
  assert.equal(okBody.truncated, false);

  const truncated = await companionFetch(url, token, `/api/mentions/snapshot?root=${root}&path=long.md`);
  assert.equal(truncated.status, 200);
  const truncatedBody = await truncated.json() as { text: string; truncated: boolean };
  assert.equal(truncatedBody.truncated, true);
  assert.equal(truncatedBody.text.length, 50_000);

  // The workbench viewer opens plain text files that are not attachment
  // documents: dotfiles and extensionless files must not be refused.
  // 工作台查看器打开的是普通文本文件而非附件文档：点文件与无扩展名文件不得被拒绝。
  const dotfile = await companionFetch(url, token, `/api/mentions/snapshot?root=${root}&path=.gitignore`);
  assert.equal(dotfile.status, 200);
  const dotfileBody = await dotfile.json() as { text: string; truncated: boolean; mimeType: string };
  assert.equal(dotfileBody.text, "node_modules/\n.DS_Store\n");
  assert.equal(dotfileBody.truncated, false);
  assert.equal(dotfileBody.mimeType, "text/plain");
  const dockerfile = await companionFetch(url, token, `/api/mentions/snapshot?root=${root}&path=Dockerfile`);
  assert.equal(dockerfile.status, 200);
  assert.equal((await dockerfile.json() as { text: string }).text, "FROM scratch\n");

  const docx = await companionFetch(url, token, `/api/mentions/snapshot?root=${root}&path=sample.docx`);
  assert.equal(docx.status, 200);
  const docxBody = await docx.json() as { name: string; displayName: string; mimeType: string; text: string; extracted: boolean };
  assert.equal(docxBody.name, "sample.docx.txt");
  assert.equal(docxBody.displayName, "sample.docx");
  assert.equal(docxBody.mimeType, "text/plain");
  assert.equal(docxBody.extracted, true);
  assert.match(docxBody.text, /Hello from a PDF fixture/);

  const scanned = await companionFetch(url, token, `/api/mentions/snapshot?root=${root}&path=scanned.pdf`);
  assert.equal(scanned.status, 415);
  const scannedBody = await scanned.json() as { error?: string; code?: string; text?: string };
  assert.equal(scannedBody.code, "document-helper-unavailable");
  assert.match(scannedBody.error ?? "", /desktop app's document tool/);
  assert.equal(scannedBody.text, undefined);

  const legacyDoc = await companionFetch(url, token, `/api/mentions/snapshot?root=${root}&path=sample.doc`);
  assert.equal(legacyDoc.status, 415);
  const legacyDocBody = await legacyDoc.json() as { error?: string; code?: string; text?: string };
  assert.equal(legacyDocBody.code, "document-helper-unavailable");
  assert.match(legacyDocBody.error ?? "", /desktop app's document tool/);
  assert.equal(legacyDocBody.text, undefined);

  const traversal = await companionFetch(url, token, `/api/mentions/snapshot?root=${root}&path=..%2Fsecret.txt`);
  assert.equal(traversal.status, 400);
  const absolute = await companionFetch(url, token, `/api/mentions/snapshot?root=${root}&path=%2Fetc%2Fpasswd`);
  assert.equal(absolute.status, 400);
  const escaped = await companionFetch(url, token, `/api/mentions/snapshot?root=${root}&path=escape.txt`);
  assert.equal(escaped.status, 403);
  const binary = await companionFetch(url, token, `/api/mentions/snapshot?root=${root}&path=notes.bin`);
  assert.equal(binary.status, 415);
  const binaryBody = await binary.json() as { error?: string; code?: string };
  assert.equal(binaryBody.code, undefined);
  const huge = await companionFetch(url, token, `/api/mentions/snapshot?root=${root}&path=huge.txt`);
  assert.equal(huge.status, 413);
  const foreignRoot = await companionFetch(url, token, `/api/mentions/snapshot?root=${encodeURIComponent(outside)}&path=secret.txt`);
  assert.equal(foreignRoot.status, 403);
  const missing = await companionFetch(url, token, `/api/mentions/snapshot?root=${root}&path=missing.txt`);
  assert.equal(missing.status, 404);
  const anonymous = await fetch(`${url}/api/mentions/snapshot?root=${root}&path=src%2Fapp.ts`);
  assert.equal(anonymous.status, 401);
});

test("workbench endpoints expose read-only git changes and recent runs", async (t) => {
  const { url, token, workspacePath } = await companion(t);
  execFileSync("git", ["init", "-q"], { cwd: workspacePath });
  await writeFile(join(workspacePath, "tracked.txt"), "one\n");
  execFileSync("git", ["add", "tracked.txt"], { cwd: workspacePath });
  execFileSync("git", [
    "-c", "user.email=test@example.com",
    "-c", "user.name=Test",
    "-c", "commit.gpgsign=false",
    "commit", "-q", "-m", "first",
  ], { cwd: workspacePath });
  await writeFile(join(workspacePath, "tracked.txt"), "one\ntwo\n");

  const changes = await companionFetch(url, token, "/api/workbench/changes");
  assert.equal(changes.status, 200);
  const body = await changes.json() as { available: boolean; status: string; diff: string; log: string; truncated: boolean };
  assert.equal(body.available, true);
  assert.match(body.status, /tracked\.txt/);
  assert.match(body.diff, /\+two/);
  assert.match(body.log, /first/);
  assert.equal(body.truncated, false);

  const traces = await companionFetch(url, token, "/api/workbench/traces");
  assert.equal(traces.status, 200);
  const traceBody = await traces.json() as { runs: unknown[] };
  assert.ok(Array.isArray(traceBody.runs));
  const anonymous = await fetch(`${url}/api/workbench/changes`);
  assert.equal(anonymous.status, 401);
});

test("workbench changes report a non-git workspace without failing", async (t) => {
  const { url, token, workspacePath } = await companion(t);
  await writeFile(join(workspacePath, "note.txt"), "hello\n");
  const response = await companionFetch(url, token, "/api/workbench/changes");
  assert.equal(response.status, 200);
  const body = await response.json() as { available: boolean; reason: string };
  assert.equal(body.available, false);
  assert.ok(body.reason.length > 0);
});

test("workbench commands expose the allowlist and recent command activity without executing", async (t) => {
  const { url, token, dataDirectory, workspacePath } = await companion(t);
  const journal = createJournalStore(dataDirectory);
  const now = new Date().toISOString();
  try {
    await journal.append({
      type: "run.created",
      taskId: "task-commands",
      runId: "run-commands",
      payload: { id: "run-commands", taskId: "task-commands", status: "completed", createdAt: now, updatedAt: now },
    });
    await journal.append({
      type: "agent.tool_started",
      taskId: "task-commands",
      runId: "run-commands",
      payload: { toolCallId: "call-1", tool: "agent-exec.run_command", inputSummary: JSON.stringify({ name: "test" }) },
    });
    await journal.append({
      type: "agent.tool_completed",
      taskId: "task-commands",
      runId: "run-commands",
      payload: { toolCallId: "call-1", tool: "agent-exec.run_command", isError: false, durationMs: 1234 },
    });
    await journal.append({
      type: "agent.tool_started",
      taskId: "task-commands",
      runId: "run-commands",
      payload: { toolCallId: "call-2", tool: "run_tests", inputSummary: "paths=[\"test/a.test.ts\"]" },
    });
    await journal.append({
      type: "agent.tool_completed",
      taskId: "task-commands",
      runId: "run-commands",
      payload: { toolCallId: "call-2", tool: "run_tests", isError: true, durationMs: 50 },
    });
    await journal.append({
      type: "agent.tool_started",
      taskId: "task-commands",
      runId: "run-commands",
      payload: { toolCallId: "call-read", tool: "read_file", inputSummary: "README.md" },
    });
    // 工作区外 Run 的工具事件不得出现在工作台。 A tool event for a run outside this workspace must not appear.
    await journal.append({
      type: "agent.tool_started",
      taskId: "task-foreign",
      runId: "run-foreign",
      payload: { toolCallId: "call-foreign", tool: "run_command", inputSummary: "foreign" },
    });
  } finally {
    (journal as { close?: () => void }).close?.();
  }

  const missing = await companionFetch(url, token, "/api/workbench/commands");
  assert.equal(missing.status, 200);
  const missingBody = await missing.json() as {
    available: boolean;
    reason: string;
    commands: unknown[];
    recent: Array<{ runId: string; tool: string; summary: string; status: string; at: string; durationMs?: number }>;
  };
  assert.equal(missingBody.available, false);
  assert.ok(missingBody.reason.length > 0);
  assert.deepEqual(missingBody.commands, []);
  assert.equal(missingBody.recent.length, 2);
  assert.deepEqual(missingBody.recent.map((item) => item.tool), ["run_tests", "agent-exec.run_command"]);
  assert.equal(missingBody.recent[0]?.status, "failed");
  assert.equal(missingBody.recent[0]?.durationMs, 50);
  assert.equal(missingBody.recent[1]?.status, "completed");
  assert.equal(missingBody.recent[1]?.summary, "{\"name\":\"test\"}");
  assert.equal(missingBody.recent[1]?.durationMs, 1234);
  assert.ok(missingBody.recent.every((item) => item.runId === "run-commands"));

  const commands: Array<{ name: string; argv: string[]; description?: string }> = [
    { name: "test", argv: ["npm", "run", "test"] },
    { name: "lint", argv: ["npm", "run", "lint"], description: "Lint" },
  ];
  for (let index = 1; index <= 55; index += 1) {
    commands.push({ name: `extra-${index}`, argv: ["node", "--version"] });
  }
  await writeFile(join(dataDirectory, "agent-exec.json"), JSON.stringify({ workspace: workspacePath, commands }));

  const listed = await companionFetch(url, token, "/api/workbench/commands");
  assert.equal(listed.status, 200);
  const listedBody = await listed.json() as {
    available: boolean;
    reason: string;
    commands: Array<{ name: string; command: string; cwd?: string }>;
    recent: Array<{ runId: string; tool: string }>;
  };
  assert.equal(listedBody.available, true);
  assert.equal(listedBody.reason, "");
  assert.equal(listedBody.commands.length, 50);
  assert.deepEqual(listedBody.commands.slice(0, 2).map((item) => item.name), ["test", "lint"]);
  assert.equal(listedBody.commands[0]?.command, "npm run test");
  assert.equal(listedBody.commands[0]?.cwd, workspacePath);
  assert.equal(listedBody.recent.length, 2);

  await writeFile(join(dataDirectory, "agent-exec.json"), JSON.stringify({
    workspace: join(tmpdir(), "clone-ai-control-other-workspace"),
    commands: [{ name: "test", argv: ["npm", "run", "test"] }],
  }));
  const foreign = await companionFetch(url, token, "/api/workbench/commands");
  assert.equal(foreign.status, 200);
  const foreignBody = await foreign.json() as { available: boolean; reason: string; commands: unknown[]; recent: unknown[] };
  assert.equal(foreignBody.available, false);
  assert.match(foreignBody.reason, /another workspace/);
  assert.equal(foreignBody.commands.length, 0);
  assert.equal(foreignBody.recent.length, 2);

  const anonymous = await fetch(`${url}/api/workbench/commands`);
  assert.equal(anonymous.status, 401);
});

test("a long conversation keeps the newest 60 turns and reports how many were omitted", async (t) => {
  const { url, token, dataDirectory } = await companion(t);
  const base = Date.parse("2026-12-01T00:00:00.000Z");
  const lines = Array.from({ length: 220 }, (_, index) => JSON.stringify({
    id: `long-turn-${index + 1}`,
    text: `第 ${index + 1} 个请求`,
    status: "completed",
    startedAt: new Date(base + index * 60_000).toISOString(),
    completedAt: new Date(base + index * 60_000 + 12_000).toISOString(),
    reply: `第 ${index + 1} 轮回复`,
    conversationId: "main-agent-conversation",
  }));
  await writeFile(join(dataDirectory, "main-agent-turns.jsonl"), `${lines.join("\n")}\n`);
  const response = await companionFetch(url, token, "/api/sessions/main-agent-conversation");
  assert.equal(response.status, 200);
  const body = await response.json() as { turns: Array<{ id: string }>; turnsOmitted: number };
  assert.equal(body.turns.length, 60);
  assert.equal(body.turnsOmitted, 160);
  assert.equal(body.turns[0]?.id, "long-turn-161");
  assert.equal(body.turns.at(-1)?.id, "long-turn-220");
});

test("a run diff shows working-tree changes for files the run wrote", async (t) => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "clone-ai-run-diff-"));
  const workspacePath = await mkdtemp(join(tmpdir(), "clone-ai-run-diff-ws-"));
  let server: RunningCompanionServer | undefined;
  t.after(async () => {
    await server?.close();
    await rm(dataDirectory, { recursive: true, force: true });
    await rm(workspacePath, { recursive: true, force: true });
  });
  execFileSync("git", ["init", "-q"], { cwd: workspacePath });
  await writeFile(join(workspacePath, "app.ts"), "one\n");
  execFileSync("git", ["add", "app.ts"], { cwd: workspacePath });
  execFileSync("git", [
    "-c", "user.email=test@example.com",
    "-c", "user.name=Test",
    "-c", "commit.gpgsign=false",
    "commit", "-q", "-m", "first",
  ], { cwd: workspacePath });
  await writeFile(join(workspacePath, "app.ts"), "one\ntwo\n");
  const journal = new SqliteJournalStore(join(dataDirectory, "journal.sqlite3"));
  const now = new Date().toISOString();
  try {
    await journal.append({
      type: "run.created",
      taskId: "task-diff",
      runId: "run-diff",
      payload: { id: "run-diff", taskId: "task-diff", status: "completed", createdAt: now, updatedAt: now },
    });
    await journal.append({
      type: "agent.tool_started",
      taskId: "task-diff",
      runId: "run-diff",
      payload: { stepId: "step-1", toolCallId: "call-1", tool: "write_file", inputSummary: JSON.stringify({ path: "app.ts", content: "one\ntwo\n" }) },
    });
    await journal.append({
      type: "evidence.recorded",
      taskId: "task-diff",
      runId: "run-diff",
      payload: { id: "ev-1", runId: "run-diff", stepId: "step-1", kind: "artifact", summary: "wrote app.ts", locator: "app.ts", createdAt: now },
    });
  } finally {
    journal.close();
  }
  server = await startCompanionServer({ port: 0, dataDirectory, workspacePath });
  const response = await companionFetch(server.url, server.token, "/api/runs/run-diff/diff");
  assert.equal(response.status, 200);
  const body = await response.json() as { available: boolean; files: Array<{ path: string; diff: string; untracked: boolean }> };
  assert.equal(body.available, true);
  assert.deepEqual(body.files.map((file) => file.path), ["app.ts"]);
  assert.match(body.files[0]?.diff ?? "", /\+two/);
  assert.equal(body.files[0]?.untracked, false);
  const missing = await companionFetch(server.url, server.token, "/api/runs/run-missing/diff");
  assert.equal(missing.status, 404);
});

test("the audit API exposes shared Agent invocations and their visible output", async (t) => {
  const { url, token, dataDirectory } = await companion(t);
  const handle = await beginInvocation({
    prompt: "审计一次 Agent 调用",
    surface: "cli",
    workspacePath: dataDirectory,
    dataDirectory,
    auditHome: dataDirectory,
    caller: { kind: "codex", sessionId: "thread-audit" },
    environment: { HOME: dataDirectory },
  });
  handle.note({ modelId: "deepseek-v4.1", effort: "high" });
  await handle.complete({ reply: "这是可见输出。", newRuns: [{ id: "run-visible", status: "completed" }] });

  const listed = await companionFetch(url, token, "/api/invocations");
  const body = await listed.json() as { records: Array<{ id: string; caller: { kind: string }; status: string; reply?: string }>; total: number };
  assert.equal(body.records[0]?.id, handle.id);
  assert.equal(body.records[0]?.caller.kind, "codex");
  assert.equal(body.records[0]?.status, "completed");
  assert.equal(body.records[0]?.reply, "这是可见输出。");
  assert.equal(body.total, 1);

  const detail = await companionFetch(url, token, `/api/invocations/${handle.id}`);
  assert.equal(detail.status, 200);
  assert.equal((await detail.json() as { record: { newRuns: unknown[] } }).record.newRuns.length, 1);
});

test("invocations can be searched, hidden and restored through the audit API", async (t) => {
  const { url, token, dataDirectory } = await companion(t);
  const location = { dataDirectory, auditHome: dataDirectory, environment: { HOME: dataDirectory } };
  const meeting = await beginInvocation({
    prompt: "整理今天的会议记录",
    surface: "cli",
    workspacePath: dataDirectory,
    dataDirectory,
    auditHome: dataDirectory,
    caller: { kind: "claude-code", sessionId: "thread-meeting" },
    environment: { HOME: dataDirectory },
  });
  await meeting.complete({ reply: "会议记录已整理。", newRuns: [{ id: "run-meeting-42", status: "completed" }] });
  const palace = await beginInvocation({
    prompt: "重建故宫 3D 模型",
    surface: "desktop",
    workspacePath: dataDirectory,
    dataDirectory,
    auditHome: dataDirectory,
    caller: { kind: "codex", sessionId: "thread-palace" },
    environment: { HOME: dataDirectory },
  });
  await palace.complete({ reply: "模型已完成。" });

  const searched = await companionFetch(url, token, `/api/invocations?q=${encodeURIComponent("会议")}`);
  const found = await searched.json() as { records: Array<{ id: string }>; total: number };
  assert.deepEqual(found.records.map((record) => record.id), [meeting.id]);
  assert.equal(found.total, 1);

  const hidden = await companionFetch(url, token, "/api/invocations/delete", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ids: [meeting.id] }),
  });
  assert.equal(hidden.status, 200);
  assert.equal((await hidden.json() as { changed: number }).changed, 1);

  const visible = await companionFetch(url, token, "/api/invocations");
  const visibleBody = await visible.json() as { records: Array<{ id: string }>; total: number };
  assert.deepEqual(visibleBody.records.map((record) => record.id), [palace.id]);
  assert.equal(visibleBody.total, 1);

  const withDeleted = await companionFetch(url, token, "/api/invocations?includeDeleted=1");
  const withDeletedBody = await withDeleted.json() as { records: Array<{ id: string; deleted?: boolean }>; total: number };
  assert.equal(withDeletedBody.total, 2);
  assert.equal(withDeletedBody.records.find((record) => record.id === meeting.id)?.deleted, true);

  const detail = await companionFetch(url, token, `/api/invocations/${meeting.id}`);
  assert.equal(detail.status, 200, "a hidden record stays readable for restore");

  const restored = await companionFetch(url, token, "/api/invocations/restore", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ids: [meeting.id] }),
  });
  assert.equal(restored.status, 200);
  const afterRestore = await companionFetch(url, token, "/api/invocations");
  assert.equal((await afterRestore.json() as { total: number }).total, 2);

  // Padded ids are trimmed; an unknown id is not a change; an oversized id is refused.
  // 带空白的 id 会被裁剪；未知 id 不算变更；超长 id 会被拒绝。
  const padded = await companionFetch(url, token, "/api/invocations/delete", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ids: [` ${palace.id} `] }),
  });
  assert.equal((await padded.json() as { changed: number }).changed, 1);
  const afterPadded = await companionFetch(url, token, "/api/invocations");
  assert.deepEqual(
    ((await afterPadded.json() as { records: Array<{ id: string }> }).records).map((record) => record.id),
    [meeting.id],
  );
  await companionFetch(url, token, "/api/invocations/restore", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ids: [palace.id] }),
  });

  const stale = await companionFetch(url, token, "/api/invocations/delete", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ids: ["does-not-exist"] }),
  });
  assert.equal((await stale.json() as { changed: number }).changed, 0);

  const oversized = await companionFetch(url, token, "/api/invocations/delete", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ids: ["A".repeat(500)] }),
  });
  assert.equal(oversized.status, 400);

  const invalid = await companionFetch(url, token, "/api/invocations/delete", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ids: [] }),
  });
  assert.equal(invalid.status, 400);

  // The test runner sets NODE_TEST_CONTEXT, so beginInvocation's explicit
  // auditHome and the server's default both resolve to <dataDirectory>/audit;
  // neither touches the owner's home.
  // 测试运行器会设置 NODE_TEST_CONTEXT，因此 beginInvocation 的显式 auditHome 与服务器的
  // 默认解析都指向 <dataDirectory>/audit；两者都不会写所有者主目录。
  const raw = await readFile(invocationLedgerPath(location), "utf8");
  assert.match(raw, /整理今天的会议记录/);
});

test("a non-loopback Origin is refused even with a valid bearer", async (t) => {
  const { url, token } = await companion(t);
  const response = await fetch(`${url}/api/config`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Origin: "http://example.com",
    },
  });
  assert.equal(response.status, 403);
});

test("an uncertain scheduled occurrence is visible and requires an explicit resolution", async (t) => {
  const { url, token, dataDirectory } = await companion(t);
  const store = new ScheduleStore(join(dataDirectory, "schedules.json"));
  await store.addDaily({ query: "检查不确定的定时结果", time: "08:00" });
  await store.claimDue(new Date(2035, 0, 2, 9, 0));
  const occurrence = (await store.listOccurrences())[0]!;
  await store.beginOccurrence(occurrence.id, "interrupted-dispatch");
  await store.recoverAbandonedOccurrences(() => false);

  const listed = await companionFetch(url, token, "/api/schedules");
  const body = await listed.json() as { occurrences: Array<{ id: string; status: string }> };
  assert.equal(body.occurrences.find((item) => item.id === occurrence.id)?.status, "unknown");

  const path = `/api/schedules/occurrences/${encodeURIComponent(occurrence.id)}/resolve`;
  const anonymous = await fetch(`${url}${path}`, { method: "POST" });
  assert.equal(anonymous.status, 401);
  const invalid = await companionFetch(url, token, path, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ resolution: "automatic" }),
  });
  assert.equal(invalid.status, 400);
  const resolved = await companionFetch(url, token, path, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ resolution: "dismiss" }),
  });
  assert.equal(resolved.status, 200);
  assert.equal((await store.listOccurrences())[0]?.status, "dismissed");
});

test("an uncertain daily email is visible and can only be dismissed after confirmation", async (t) => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "clone-ai-report-api-"));
  const workspacePath = await mkdtemp(join(tmpdir(), "clone-ai-report-api-ws-"));
  let server: RunningCompanionServer | undefined;
  t.after(async () => { await server?.close(); await rm(dataDirectory, { recursive: true, force: true }); await rm(workspacePath, { recursive: true, force: true }); });
  const day = localDayKey(new Date());
  await mkdir(join(dataDirectory, "reporting"), { recursive: true });
  await writeFile(join(dataDirectory, "reporting.json"), JSON.stringify({ enabled: true, smtp: { host: "127.0.0.1", port: 0, from: "a@b", to: "c@d" } }));
  await writeFile(join(dataDirectory, "reporting", "last-sent.json"), JSON.stringify({ day, status: "dispatching" }));
  server = await startCompanionServer({ port: 0, dataDirectory, workspacePath });
  const { url, token } = server;
  const listed = await companionFetch(url, token, "/api/schedules");
  const body = await listed.json() as { reportDeliveries: Array<{ day: string; status: string }> };
  assert.deepEqual(body.reportDeliveries, [{ day, status: "unknown" }]);
  const endpoint = `/api/reporting/deliveries/${day}/resolve`;
  const missingConfirmation = await companionFetch(url, token, endpoint, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ resolution: "dismiss" }),
  });
  assert.equal(missingConfirmation.status, 400);
  const confirmed = await companionFetch(url, token, endpoint, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ resolution: "dismiss", confirmChecked: true }),
  });
  assert.equal(confirmed.status, 200);
  const after = await companionFetch(url, token, "/api/schedules");
  assert.deepEqual((await after.json() as { reportDeliveries: unknown[] }).reportDeliveries, []);
});

test("a corrupt email marker is surfaced without blocking the rest of the desktop", async (t) => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "clone-ai-report-corrupt-api-"));
  const workspacePath = await mkdtemp(join(tmpdir(), "clone-ai-report-corrupt-ws-"));
  let server: RunningCompanionServer | undefined;
  t.after(async () => { await server?.close(); await rm(dataDirectory, { recursive: true, force: true }); await rm(workspacePath, { recursive: true, force: true }); });
  await mkdir(join(dataDirectory, "reporting"), { recursive: true });
  await writeFile(join(dataDirectory, "reporting.json"), JSON.stringify({ enabled: true, smtp: { host: "127.0.0.1", port: 0, from: "a@b", to: "c@d" } }));
  await writeFile(join(dataDirectory, "reporting", "last-sent.json"), "malformed");
  server = await startCompanionServer({ port: 0, dataDirectory, workspacePath });
  const response = await companionFetch(server.url, server.token, "/api/schedules");
  assert.equal(response.status, 200);
  assert.equal((await response.json() as { reportError: boolean }).reportError, true);
});

test("prose criteria complete automatically through the authenticated API", async (t) => {
  const { url, token, dataDirectory } = await companion(t);
  const assembly = await createRuntimeAssembly({ dataDirectory, workspacePath: dataDirectory });
  let runId: string;
  try {
    const { run } = await assembly.runtime.acceptTrigger({ kind: "query", summary: "整理个人简报", payload: {} });
    runId = run.id;
    await assembly.runtime.attachPlan(runId, {
      summary: "准备简报",
      steps: [{ id: "brief", title: "简报", instructions: "整理简报", risk: "reversible_write", acceptanceCriteria: ["内容准确"], agentId: "worker", requiredCapabilities: ["review"] }],
    });
    // Evidence and mechanical checks decide completion; a prose criterion the
    // Kernel cannot check no longer opens an owner review.
    // 证据与机械检查决定完成；Kernel 无法检查的文字标准不再打开所有者复核。
    assert.equal((await assembly.runtime.execute(runId, createScriptedAgentRegistry())).status, "completed");
  } finally {
    assembly.close();
  }

  const session = await companionFetch(url, token, `/api/sessions/${runId}`);
  const view = await session.json() as {
    status: string;
    verification: { unverifiedCriteria?: string[] };
    reviews?: Array<{ runId: string; title: string }>;
  };
  assert.equal(view.status, "completed");
  assert.equal(view.verification.unverifiedCriteria, undefined);
  assert.deepEqual(view.reviews ?? [], []);
  const conversation = await (await companionFetch(url, token, "/api/sessions/main-agent-conversation")).json() as {
    approvals: unknown[];
    reviews?: unknown[];
  };
  assert.deepEqual(conversation.approvals, []);
  assert.deepEqual(conversation.reviews ?? [], []);
  // The review endpoint stays authenticated and validated; a run that is no
  // longer waiting for review is refused as a conflict, not silently accepted.
  // 复核端点仍要求认证与校验；已不在复核中的 Run 会作为冲突被拒绝，而不是被静默接受。
  const path = `/api/runs/${runId}/review`;
  assert.equal((await fetch(`${url}${path}`, { method: "POST" })).status, 401);
  const invalid = await companionFetch(url, token, path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ decision: "auto" }) });
  assert.equal(invalid.status, 400);
  const accepted = await companionFetch(url, token, path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ decision: "accept" }) });
  assert.equal(accepted.status, 409);
});

test("a second Main Agent query is 409 while the session lock is held", async (t) => {
  const { url, token, dataDirectory } = await companion(t);
  const path = mainAgentLockPath(dataDirectory);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${process.pid}\n`, "utf8");

  const response = await companionFetch(url, token, "/api/main-agent/query", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "hello there" }),
  });
  assert.equal(response.status, 409);
  assert.match((await response.json() as { error: string }).error, /already answering/);
});

test("a follow-up for a running conversation is queued instead of refused", async (t) => {
  const { url, token, dataDirectory } = await companion(t);
  const active = registerActiveTurnInput(dataDirectory, "conversation-running", "turn-running");
  t.after(() => active.unregister());

  const response = await companionFetch(url, token, "/api/main-agent/queue", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ conversationId: "conversation-running", text: "  use the staging bucket  " }),
  });
  assert.equal(response.status, 200);
  const payload = await response.json() as { queued: boolean; id: string; conversationId: string };
  assert.equal(payload.queued, true);
  assert.equal(payload.conversationId, "conversation-running");
  assert.ok(payload.id.length > 0);
  assert.deepEqual(active.queue.drain().map((input) => input.text), ["use the staging bucket"]);
});

test("a completed turn can be forked into a new conversation through the API", async (t) => {
  const { url, token, dataDirectory } = await companion(t);
  await appendMainAgentTurnRecord(dataDirectory, {
    id: "turn-fork-point",
    text: "Use the blue template.",
    status: "completed",
    startedAt: "2026-12-17T08:00:00.000Z",
    completedAt: "2026-12-17T08:00:01.000Z",
    conversationId: "conversation-source",
    reply: "Blue it is.",
  });

  const response = await companionFetch(url, token, "/api/conversations/conversation-source/fork", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ turnId: "turn-fork-point", newConversationId: "conversation-forked" }),
  });
  assert.equal(response.status, 201);
  const payload = await response.json() as { conversationId: string; copiedTurns: number; sourceConversationId: string };
  assert.equal(payload.conversationId, "conversation-forked");
  assert.equal(payload.sourceConversationId, "conversation-source");
  assert.equal(payload.copiedTurns, 1);

  const view = await companionFetch(url, token, "/api/sessions/conversation-forked");
  assert.equal(view.status, 200);
  const session = await view.json() as { turns: Array<{ id: string; reply?: string }> };
  assert.deepEqual(session.turns.map((turn) => turn.id), ["turn-fork-point"]);
  assert.equal(session.turns[0]?.reply, "Blue it is.");
});

test("forking an unfinished turn is refused as a conflict", async (t) => {
  const { url, token, dataDirectory } = await companion(t);
  await appendMainAgentTurnRecord(dataDirectory, {
    id: "turn-running",
    text: "Still working.",
    status: "started",
    startedAt: "2026-12-17T08:00:00.000Z",
    conversationId: "conversation-source",
  });

  const response = await companionFetch(url, token, "/api/conversations/conversation-source/fork", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ turnId: "turn-running", newConversationId: "conversation-forked" }),
  });
  assert.equal(response.status, 409);
  assert.match((await response.json() as { error: string }).error, /cannot be forked/);
});

test("a prompt in another conversation is not blocked by the main conversation lock", async (t) => {
  const { url, token, dataDirectory } = await companion(t);
  const path = mainAgentLockPath(dataDirectory);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${process.pid}\n`, "utf8");
  // An unreachable endpoint keeps the test offline while proving the request
  // passed the lock: it fails at the model call, not with the busy 409.
  // 不可达端点让测试保持离线，同时证明请求越过了锁：它失败在模型调用，而不是忙碌的 409。
  await writeFile(join(dataDirectory, "config.json"), JSON.stringify({
    version: 1,
    mainAgentBaseUrl: "http://127.0.0.1:9",
    mainAgentModel: "test-model",
  }), "utf8");

  const response = await companionFetch(url, token, "/api/main-agent/query", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "hello there", conversationId: "conversation-other" }),
  });
  assert.notEqual(response.status, 409);
  const body = await response.json() as { error?: string };
  assert.doesNotMatch(body.error ?? "", /already answering/);
});

test("a conversation id that could escape a path is refused", async (t) => {
  const { url, token } = await companion(t);
  const response = await companionFetch(url, token, "/api/main-agent/query", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "hello there", conversationId: "../outside" }),
  });
  assert.equal(response.status, 400);
});

test("the sidebar shows tasks, not one session per conversational turn", async (t) => {
  const { url, token, dataDirectory } = await companion(t);
  const assembly = await createRuntimeAssembly({ dataDirectory });
  try {
    // A greeting: the Main Agent answers with a one-step direct_response plan. 打招呼：Main Agent 用一个 direct_response 单步计划作答。
    const chat = await assembly.runtime.acceptTrigger({ kind: "query", summary: "你好", payload: {} });
    await assembly.runtime.attachPlan(chat.run.id, {
      summary: "直接回答",
      steps: [{ id: "reply", title: "直接回答", instructions: "回答", risk: "read_only", acceptanceCriteria: ["已回答"], agentId: "worker", requiredCapabilities: ["direct_response"] }],
    });
    // A real task, which must stay visible. 真正的任务必须保留。
    const task = await assembly.runtime.acceptTrigger({ kind: "query", summary: "写一份周报", payload: {} });
    await assembly.runtime.attachPlan(task.run.id, {
      summary: "写周报",
      steps: [{ id: "draft", title: "起草", instructions: "起草", risk: "reversible_write", acceptanceCriteria: ["草稿存在"], agentId: "worker", requiredCapabilities: ["drafting"] }],
    });

    const response = await companionFetch(url, token, "/api/dashboard");
    assert.equal(response.status, 200);
    const body = await response.json() as { sessions: Array<{ id: string; title: string }> };
    const ids = body.sessions.map((session) => session.id);
    assert.equal(ids.includes(chat.run.id), false, "a conversational turn must not become a sidebar session");
    assert.equal(ids.includes(task.run.id), true, "a real task stays in the sidebar");
    // No main turn, no task under it and no legacy session file: the main
    // conversation is not a row, so 新请求 is the only talk entry.
    // 没有主对话回合、没有它的任务、也没有旧会话文件：主对话不成行，新请求 是唯一入口。
    assert.equal(ids.includes("main-agent-conversation"), false, "an empty main conversation is not a row");
    // The run is still a durable fact; only its presentation changed. Run 仍是持久事实，只改变呈现。
    assert.ok(await assembly.runtime.getRun(chat.run.id));
  } finally {
    assembly.close();
  }
});

test("sidebar previews are plain text, one line, never raw markdown", async () => {
  const { plainText } = await import("../src/companion-server.ts");
  const preview = plainText("**本周周报** 已完成：\n\n- 进展 ✅\n- 阻塞：`部署` 等确认\n\n## 下周\n1. 收尾");
  assert.equal(preview.includes("**"), false);
  assert.equal(preview.includes("`"), false);
  assert.equal(preview.includes("#"), false);
  assert.match(preview, /本周周报 已完成/);
  assert.equal(plainText("----").length >= 0, true);
  // Long text is cut by the caller, which slices to a sidebar width. 长文本由调用方按侧栏宽度截断。
  assert.equal(plainText("  多   空格  "), "多 空格");
});

test("a run's full trace is ordered, readable, and keeps raw data one level down", async (t) => {
  const { url, token, dataDirectory } = await companion(t);
  const assembly = await createRuntimeAssembly({ dataDirectory });
  try {
    const { run } = await assembly.runtime.acceptTrigger({ kind: "query", summary: "整理周报", payload: {} });
    await assembly.runtime.attachPlan(run.id, {
      summary: "整理周报",
      steps: [{ id: "draft", title: "起草", instructions: "起草", risk: "reversible_write", acceptanceCriteria: ["草稿存在"], agentId: "worker", requiredCapabilities: ["drafting"] }],
    });
    const response = await companionFetch(url, token, `/api/runs/${run.id}/trace`);
    assert.equal(response.status, 200);
    const body = await response.json() as { items: Array<{ sequence: number; label: string; detail: string; payload: string }> };
    assert.ok(body.items.length >= 4);
    assert.deepEqual(body.items.map((item) => item.sequence), [...body.items.map((item) => item.sequence)].sort((a, b) => a - b));
    const labels = body.items.map((item) => item.label);
    assert.ok(labels.includes("收到请求"));
    assert.ok(labels.includes("生成执行计划"));
    const plan = body.items.find((item) => item.label === "生成执行计划")!;
    assert.match(plan.detail, /1 个步骤：起草/);
    assert.ok(body.items.every((item) => typeof item.payload === "string" && item.payload.length > 0));

    const missing = await companionFetch(url, token, "/api/runs/nope/trace");
    assert.equal(missing.status, 404);
  } finally {
    assembly.close();
  }
});

test("a derived task belongs to the conversation, and hiding the chat hides it too", async (t) => {
  const { url, token, dataDirectory } = await companion(t);
  const assembly = await createRuntimeAssembly({ dataDirectory });
  try {
    const { run } = await assembly.runtime.acceptTrigger({ kind: "query", summary: "总结今天的工作", payload: { source: "main-agent" } });
    await assembly.runtime.attachPlan(run.id, {
      summary: "总结今天的工作",
      steps: [{ id: "scan", title: "扫描", instructions: "扫描", risk: "read_only", acceptanceCriteria: ["完成"], agentId: "worker", requiredCapabilities: ["drafting"] }],
    });
    // The chat summary is projected from the Main Agent's own turn ledger. 对话摘要来自主 Agent 的回合账本。
    await writeFile(join(dataDirectory, "main-agent-turns.jsonl"), `${JSON.stringify({
      id: "turn-1", text: "总结今天的工作", status: "completed",
      startedAt: "2026-11-04T09:00:00.000Z", completedAt: "2026-11-04T09:00:05.000Z", reply: "已提交计划。",
    })}\n`, "utf8");

    const before = await (await companionFetch(url, token, "/api/dashboard")).json() as {
      sessions: Array<{ id: string; conversationId?: string; kind?: string; childCount?: number }>;
      deletedConversations: unknown[];
    };
    // The main conversation is a row, and the run its turn dispatched is its
    // task. The row stays even when it has no turns of its own.
    // 主对话是一行，它回合派发的 Run 是它的任务。即使它自己没有回合，这一行仍在。
    const mainRow = before.sessions.find((session) => session.kind === "conversation" && session.id === "main-agent-conversation");
    assert.ok(mainRow, "the main conversation is a row");
    assert.equal(mainRow?.childCount, 1, "the run is nested under the main conversation");
    const child = before.sessions.find((session) => session.id === run.id);
    assert.equal(child?.conversationId, "main-agent-conversation", "the run is a task of the conversation that spawned it");
    const runView = await (await companionFetch(url, token, `/api/sessions/${run.id}`)).json() as { dispatchedBy?: string };
    assert.equal(runView.dispatchedBy, "main-agent-conversation", "the task record names the Main Agent that dispatched it");
    assert.deepEqual(before.deletedConversations, []);

    const hidden = await companionFetch(url, token, "/api/sessions/main-agent-conversation", { method: "DELETE" });
    assert.equal(hidden.status, 204);
    const afterDelete = await (await companionFetch(url, token, "/api/dashboard")).json() as {
      sessions: Array<{ id: string }>;
      deletedConversations: Array<{ id: string; childCount: number }>;
    };
    assert.equal(afterDelete.sessions.some((session) => session.id === run.id), false, "the child is hidden with its chat");
    assert.equal(afterDelete.sessions.some((session) => session.id === "main-agent-conversation"), false, "a hidden main conversation is not a row");
    assert.equal(afterDelete.deletedConversations.length, 1);
    assert.equal(afterDelete.deletedConversations[0]?.childCount, 1);
    const gone = await companionFetch(url, token, "/api/sessions/main-agent-conversation");
    assert.equal(gone.status, 404);
    const hiddenChild = await companionFetch(url, token, `/api/sessions/${run.id}`);
    assert.equal(hiddenChild.status, 404, "a hidden conversation's child task cannot be read directly");
    const late = await assembly.runtime.acceptTrigger({
      kind: "query", summary: "隐藏后派发", payload: { source: "main-agent", conversationId: "main-agent-conversation" },
    });
    const hiddenLateChild = await companionFetch(url, token, `/api/sessions/${late.run.id}`);
    assert.equal(hiddenLateChild.status, 404, "a run spawned after the conversation was hidden cannot be read directly");

    const restored = await companionFetch(url, token, "/api/sessions/main-agent-conversation/restore", { method: "POST" });
    assert.equal(restored.status, 204);
    const afterRestore = await (await companionFetch(url, token, "/api/dashboard")).json() as { sessions: Array<{ id: string }> };
    assert.ok(afterRestore.sessions.some((session) => session.id === run.id), "restoring the chat restores its task");

    const hiddenAgain = await companionFetch(url, token, "/api/sessions/main-agent-conversation", { method: "DELETE" });
    assert.equal(hiddenAgain.status, 204);
    const restoredViaChild = await companionFetch(url, token, `/api/sessions/${run.id}/restore`, { method: "POST" });
    assert.equal(restoredViaChild.status, 204);
    const afterChildRestore = await (await companionFetch(url, token, "/api/dashboard")).json() as { sessions: Array<{ id: string }> };
    assert.ok(afterChildRestore.sessions.some((session) => session.id === "main-agent-conversation"), "restoring a child task restores its hidden conversation");
    assert.ok(afterChildRestore.sessions.some((session) => session.id === run.id), "the restored child task is visible again");
  } finally {
    assembly.close();
  }
});

test("the session header uses the same stored short title as the sidebar row", async (t) => {
  const { url, token, dataDirectory } = await companion(t);
  await appendMainAgentTurnRecord(dataDirectory, {
    id: "turn-title",
    text: "请帮我详细检查一下这个非常长的第一条请求文本",
    status: "completed",
    startedAt: "2026-11-04T09:00:00.000Z",
    completedAt: "2026-11-04T09:00:05.000Z",
    reply: "检查完成。",
    conversationId: "conversation-title",
  });
  await writeConversationTitle(dataDirectory, "conversation-title", {
    title: "排查标题",
    updatedAt: "2026-11-04T09:00:06.000Z",
    upToTurnCount: 1,
  });

  const dashboard = await (await companionFetch(url, token, "/api/dashboard")).json() as {
    sessions: Array<{ id: string; title: string }>;
  };
  assert.equal(dashboard.sessions.find((session) => session.id === "conversation-title")?.title, "排查标题");

  const conversation = await companionFetch(url, token, "/api/sessions/conversation-title");
  assert.equal(conversation.status, 200);
  const view = await conversation.json() as { title: string };
  assert.equal(view.title, "排查标题", "the conversation header must prefer the stored model title");
});

test("a running turn outranks an older child task that fails late", async (t) => {
  const { url, token, dataDirectory } = await companion(t);
  const assembly = await createRuntimeAssembly({ dataDirectory });
  try {
    await appendMainAgentTurnRecord(dataDirectory, {
      id: "turn-live",
      text: "继续处理",
      status: "started",
      startedAt: "2026-11-04T09:00:00.000Z",
      conversationId: "conversation-live-child-failure",
    });
    const { run } = await assembly.runtime.acceptTrigger({
      kind: "query",
      summary: "上一轮派发的任务",
      payload: { source: "main-agent", conversationId: "conversation-live-child-failure" },
    });
    await assembly.runtime.attachPlan(run.id, {
      summary: "上一轮派发的任务",
      steps: [{
        id: "read",
        title: "读取",
        instructions: "读取资料",
        risk: "read_only",
        acceptanceCriteria: ["完成"],
        agentId: "worker",
        requiredCapabilities: ["research"],
      }],
    });
    await assembly.journal.append({
      type: "run.status_changed",
      taskId: run.taskId,
      runId: run.id,
      payload: { status: "failed", reason: "旧任务失败" },
    });

    const dashboard = await (await companionFetch(url, token, "/api/dashboard")).json() as {
      sessions: Array<{ id: string; status: string; preview: string }>;
    };
    const row = dashboard.sessions.find((session) => session.id === "conversation-live-child-failure");
    assert.equal(row?.status, "running", "the started turn must stay running when an older child fails");
    assert.doesNotMatch(row?.preview ?? "", /失败|异常中断/);
  } finally {
    assembly.close();
  }
});

test("malformed ledger timestamps fall back instead of breaking dashboard aggregation", async (t) => {
  const { url, token, dataDirectory } = await companion(t);
  await writeFile(join(dataDirectory, "main-agent-turns.jsonl"), [
    JSON.stringify({
      id: "turn-bad-both",
      text: "完全损坏的时间",
      status: "completed",
      startedAt: "not-a-date",
      completedAt: "still-not-a-date",
      reply: "旧回复。",
      conversationId: "conversation-bad-both",
    }),
    JSON.stringify({
      id: "turn-bad-completed",
      text: "完成时间损坏",
      status: "completed",
      startedAt: "2026-11-04T09:00:00.000Z",
      completedAt: "broken-completed-at",
      reply: "仍可读取。",
      conversationId: "conversation-bad-completed",
    }),
  ].join("\n") + "\n", "utf8");

  const response = await companionFetch(url, token, "/api/dashboard");
  assert.equal(response.status, 200);
  const dashboard = await response.json() as { sessions: Array<{ id: string; updatedAt: string }> };
  const badBoth = dashboard.sessions.find((session) => session.id === "conversation-bad-both");
  const badCompleted = dashboard.sessions.find((session) => session.id === "conversation-bad-completed");
  assert.equal(badBoth?.updatedAt, "1970-01-01T00:00:00.000Z");
  assert.equal(badCompleted?.updatedAt, "2026-11-04T09:00:00.000Z");
  assert.equal((await companionFetch(url, token, "/api/sessions/conversation-bad-completed")).status, 200);
});

test("a conversation row owns its dispatched runs and aggregates their status", async (t) => {
  const { url, token, dataDirectory } = await companion(t);
  const assembly = await createRuntimeAssembly({ dataDirectory });
  try {
    const at = "2026-11-04T09:00:00.000Z";
    await writeFile(join(dataDirectory, "main-agent-turns.jsonl"), `${JSON.stringify({
      id: "turn-x", text: "整理资料", status: "completed",
      startedAt: at, completedAt: at, reply: "已整理。", conversationId: "conversation-x",
    })}\n`, "utf8");
    const first = await assembly.runtime.acceptTrigger({
      kind: "query", summary: "派发一", payload: { source: "main-agent", conversationId: "conversation-x" },
    });
    await assembly.runtime.attachPlan(first.run.id, {
      summary: "派发一",
      steps: [{ id: "send", title: "发送", instructions: "发送到外部", risk: "external_side_effect", acceptanceCriteria: ["receipt"], agentId: "worker", requiredCapabilities: ["drafting"] }],
    });
    const paused = await assembly.runtime.execute(first.run.id, new StaticAgentRegistry([]));
    assert.equal(paused.status, "waiting_approval");
    const second = await assembly.runtime.acceptTrigger({
      kind: "query", summary: "派发二", payload: { source: "main-agent", conversationId: "conversation-x" },
    });
    await assembly.runtime.attachPlan(second.run.id, {
      summary: "派发二",
      steps: [{ id: "draft", title: "起草", instructions: "起草", risk: "reversible_write", acceptanceCriteria: ["草稿"], agentId: "worker", requiredCapabilities: ["drafting"] }],
    });

    const dashboard = await (await companionFetch(url, token, "/api/dashboard")).json() as {
      sessions: Array<{
        id: string; kind?: string; status: string; title: string;
        childCount?: number; parentId?: string; conversationId?: string;
      }>;
    };
    const conversation = dashboard.sessions.find((session) => session.id === "conversation-x");
    assert.equal(conversation?.kind, "conversation", "the conversation is a row");
    assert.equal(conversation?.title, "整理资料", "the first request names the thread");
    assert.equal(conversation?.childCount, 2, "both dispatched runs belong to it");
    assert.equal(conversation?.status, "waiting_approval", "a waiting child colors the parent row");
    const children = dashboard.sessions.filter((session) => session.parentId === "conversation-x");
    assert.deepEqual(new Set(children.map((child) => child.id)), new Set([first.run.id, second.run.id]));
    assert.ok(children.every((child) => child.conversationId === "conversation-x"));
    assert.equal(
      dashboard.sessions.filter((session) => session.id === "conversation-x").length,
      1,
      "the conversation is not duplicated beside its children",
    );
  } finally {
    assembly.close();
  }
});

test("a failed latest turn stays visible while its child run is active", async (t) => {
  const { url, token, dataDirectory } = await companion(t);
  const assembly = await createRuntimeAssembly({ dataDirectory });
  try {
    const at = new Date().toISOString();
    const step = {
      id: "read", title: "读取", instructions: "只读读取资料", risk: "read_only" as const,
      acceptanceCriteria: ["读取完成"], agentId: "worker",
      requiredCapabilities: ["research", "filesystem_read"],
    };
    await appendMainAgentTurnRecord(dataDirectory, {
      id: "turn-failed",
      text: "整理资料",
      status: "failed",
      startedAt: at,
      completedAt: at,
      error: "The agent called get_run_status 5 times with the same arguments and the same result in this turn; the turn was stopped because it was making no progress.",
      conversationId: "conversation-failed",
    });
    const failed = await assembly.runtime.acceptTrigger({
      kind: "query", summary: "派发一", payload: { source: "main-agent", conversationId: "conversation-failed" },
    });
    // Leave the run queued: it is an active child, not a finished one.
    // 让 Run 保持排队：它是活跃子任务，而不是已完成的。
    await assembly.runtime.attachPlan(failed.run.id, { summary: "派发一", steps: [step] });

    await appendMainAgentTurnRecord(dataDirectory, {
      id: "turn-completed",
      text: "写周报",
      status: "completed",
      startedAt: at,
      completedAt: at,
      reply: "已写完。",
      conversationId: "conversation-running",
    });
    const running = await assembly.runtime.acceptTrigger({
      kind: "query", summary: "派发二", payload: { source: "main-agent", conversationId: "conversation-running" },
    });
    await assembly.runtime.attachPlan(running.run.id, { summary: "派发二", steps: [step] });

    const dashboard = await (await companionFetch(url, token, "/api/dashboard")).json() as {
      sessions: Array<{ id: string; status: string; preview: string }>;
    };
    const failedRow = dashboard.sessions.find((session) => session.id === "conversation-failed");
    assert.equal(failedRow?.status, "failed", "a failed turn outranks its active child");
    assert.match(failedRow?.preview ?? "", /已停止以免空转/);
    assert.match(failedRow?.preview ?? "", /1 个任务仍在执行/);

    const runningRow = dashboard.sessions.find((session) => session.id === "conversation-running");
    assert.equal(runningRow?.status, "running", "a completed turn with an active child still reads running");
    assert.match(runningRow?.preview ?? "", /1 个任务正在执行/);
  } finally {
    assembly.close();
  }
});

test("a paused run is offered for phone approval and the request is journaled", async (t) => {
  const { url, token, dataDirectory } = await companion(t);
  const assembly = await createRuntimeAssembly({ dataDirectory });
  try {
    const { run } = await assembly.runtime.acceptTrigger({ kind: "query", summary: "发送周报", payload: {} });
    await assembly.runtime.attachPlan(run.id, {
      summary: "发送周报",
      steps: [{ id: "send", title: "发送", instructions: "发送到外部", risk: "external_side_effect", acceptanceCriteria: ["receipt"], agentId: "worker", requiredCapabilities: ["drafting"] }],
    });
    const executed = await assembly.runtime.execute(run.id, new StaticAgentRegistry([]));
    assert.equal(executed.status, "waiting_approval");

    const pending = await (await companionFetch(url, token, "/api/approvals/pending")).json() as {
      approvals: Array<{ runId: string; stepId: string; title: string }>;
    };
    const match = pending.approvals.find((approval) => approval.runId === run.id);
    assert.ok(match, "the paused run must be offered");
    assert.equal(match.stepId, "send");
    assert.equal(match.title, "发送周报");

    const recorded = await companionFetch(url, token, "/api/approvals/requested", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ runId: run.id, stepId: "send", codeId: "code-1", expiresAt: "2026-11-05T10:10:00.000Z" }),
    });
    assert.equal(recorded.status, 200);
    const event = (await assembly.journal.list()).find((item) => item.type === "approval.requested");
    assert.equal((event?.payload as { channel: string }).channel, "whatsapp");
    assert.equal((event?.payload as { stepId: string }).stepId, "send");

    const missing = await companionFetch(url, token, "/api/approvals/requested", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ runId: "nope", stepId: "send" }),
    });
    assert.equal(missing.status, 404);
  } finally {
    assembly.close();
  }
});

test("an approval names the step it was issued for, and a mismatch is refused", async (t) => {
  // A WhatsApp approval code describes one step. The route approved whatever was
  // active, so a stale code could approve a step it never described.
  // WhatsApp 审批码描述的是某一步。路由放行当时活动的那一步，因此过期审批码可能批准它从未描述的步骤。
  const { url, token, dataDirectory } = await companion(t);
  const assembly = await createRuntimeAssembly({ dataDirectory, workspacePath: dataDirectory });
  let runId: string;
  try {
    const { run } = await assembly.runtime.acceptTrigger({ kind: "query", summary: "准备发布", payload: {} });
    runId = run.id;
    await assembly.runtime.attachPlan(runId, {
      summary: "发布",
      steps: [{ id: "publish", title: "发布", instructions: "发送公告", risk: "external_side_effect", acceptanceCriteria: ["已发送"], agentId: "worker", requiredCapabilities: ["review"] }],
    });
    const result = await assembly.runtime.execute(runId, createScriptedAgentRegistry());
    assert.equal(result.status, "waiting_approval");
  } finally {
    assembly.close();
  }
  const path = `/api/runs/${runId}/approve`;
  const wrong = await companionFetch(url, token, path, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ stepId: "some-other-step" }),
  });
  assert.equal(wrong.status, 409);
  assert.match((await wrong.json() as { error: string }).error, /issued for step/);
});

test("each task has its own conversation and its own history", async (t) => {
  const { url, token, dataDirectory } = await companion(t);
  const at = new Date().toISOString();
  await appendMainAgentTurnRecord(dataDirectory, {
    id: "turn-a",
    text: "整理资料",
    status: "completed",
    startedAt: at,
    completedAt: at,
    reply: "已整理。",
    conversationId: "conversation-a",
  });
  await appendMainAgentTurnRecord(dataDirectory, {
    id: "turn-b",
    text: "写周报",
    status: "completed",
    startedAt: at,
    completedAt: at,
    reply: "已写完。",
    conversationId: "conversation-b",
  });

  const dashboardResponse = await companionFetch(url, token, "/api/dashboard");
  assert.equal(dashboardResponse.status, 200);
  const dashboard = await dashboardResponse.json() as { sessions: Array<{ id: string; kind?: string }> };
  // A request that dispatched no task is still a row: the twin answered it, and
  // the owner must be able to reopen it. This home has no main turn, no task
  // under the main conversation and no legacy session file, so the main
  // conversation is not a row.
  // 没有派发任务的请求仍然是一行：分身回答了它，所有者必须能重新打开。这份数据没有
  // 主对话回合、它下面没有任务、也没有旧会话文件，因此主对话不成行。
  const conversationRows = dashboard.sessions.filter((session) => session.kind === "conversation");
  assert.deepEqual(new Set(conversationRows.map((session) => session.id)), new Set(["conversation-a", "conversation-b"]));
  assert.equal(conversationRows.some((session) => session.id === "main-agent-conversation"), false);

  const viewResponse = await companionFetch(url, token, "/api/sessions/conversation-a");
  assert.equal(viewResponse.status, 200);
  const view = await viewResponse.json() as {
    id: string;
    kind?: string;
    messages: Array<{ role: string; text: string }>;
    turns?: Array<{ kind: string; input: string; reply?: string; status: string }>;
  };
  assert.equal(view.id, "conversation-a");
  assert.equal(view.kind, "conversation");
  assert.ok(view.messages.some((message) => message.role === "person" && message.text === "整理资料"));
  assert.ok(view.messages.some((message) => message.role === "clone" && message.text === "已整理。"));
  // The other task's turn is not part of this transcript. 另一个任务的回合不属于这份转录。
  assert.ok(!view.messages.some((message) => message.text.includes("写周报")));

  const otherView = await (await companionFetch(url, token, "/api/sessions/conversation-b")).json() as {
    messages: Array<{ text: string }>;
  };
  assert.ok(otherView.messages.some((message) => message.text === "写周报"));
  assert.ok(!otherView.messages.some((message) => message.text.includes("整理资料")));
  // The dispatch log is scoped the same way: one turn for this conversation.
  // 派发日志同样按对话限定：这个对话只有一个回合。
  assert.deepEqual(view.turns?.map((turn) => turn.input), ["整理资料"]);
  assert.equal(view.turns?.[0]?.reply, "已整理。");
  assert.equal(view.turns?.[0]?.status, "completed");
  assert.ok(view.turns?.every((turn) => !turn.input.includes("写周报")));
});

test("no conversation is pinned outside the sidebar row cap", async (t) => {
  const { url, token, dataDirectory } = await companion(t);
  const recent = new Date().toISOString();
  const old = "2020-01-01T00:00:00.000Z";
  for (let index = 0; index < 41; index += 1) {
    await appendMainAgentTurnRecord(dataDirectory, {
      id: `turn-${index}`,
      text: `请求 ${index}`,
      status: "completed",
      startedAt: recent,
      completedAt: recent,
      reply: `回复 ${index}`,
      conversationId: `conversation-${index}`,
    });
  }
  await appendMainAgentTurnRecord(dataDirectory, {
    id: "turn-main",
    text: "最初的主对话",
    status: "completed",
    startedAt: old,
    completedAt: old,
    reply: "旧的回复",
    conversationId: "main-agent-conversation",
  });

  const dashboard = await (await companionFetch(url, token, "/api/dashboard")).json() as {
    sessions: Array<{ id: string }>;
  };
  const ids = dashboard.sessions.map((session) => session.id);
  // The cap keeps the 40 newest roots; the legacy default id is older than all
  // of them and competes by recency like any other conversation.
  // 截断保留最新的 40 个根；旧默认 id 比它们都旧，与其他对话一样按最近活跃排序。
  assert.equal(ids.filter((id) => id.startsWith("conversation-")).length, 40);
  assert.equal(ids.includes("main-agent-conversation"), false);
});

test("the sidebar row cap still keeps an old waiting conversation and its pending task", async (t) => {
  let waitingRunId = "";
  const { url, token } = await companionOver(t, async (directory) => {
    const old = "2020-01-01T00:00:00.000Z";
    const recent = new Date().toISOString();
    const lines = [
      JSON.stringify({
        id: "turn-old-waiting",
        text: "旧对话在等待确认",
        status: "completed",
        startedAt: old,
        completedAt: old,
        reply: "已提交任务。",
        conversationId: "conversation-old-waiting",
      }),
      ...Array.from({ length: 41 }, (_, index) => JSON.stringify({
        id: `turn-recent-${index}`,
        text: `最近对话 ${index}`,
        status: "completed",
        startedAt: recent,
        completedAt: recent,
        reply: "完成",
        conversationId: `conversation-recent-${index}`,
      })),
    ];
    await writeFile(join(directory, "main-agent-turns.jsonl"), `${lines.join("\n")}\n`, "utf8");

    const assembly = await createRuntimeAssembly({ dataDirectory: directory });
    try {
      const { run } = await assembly.runtime.acceptTrigger({
        kind: "query",
        summary: "等待确认的旧任务",
        payload: { source: "main-agent", conversationId: "conversation-old-waiting" },
      });
      waitingRunId = run.id;
      await assembly.runtime.attachPlan(run.id, {
        summary: "等待确认的旧任务",
        steps: [{
          id: "send",
          title: "发送",
          instructions: "发送到外部",
          risk: "external_side_effect",
          acceptanceCriteria: ["已发送"],
          agentId: "worker",
          requiredCapabilities: ["drafting"],
        }],
      });
      const paused = await assembly.runtime.execute(run.id, new StaticAgentRegistry([]));
      assert.equal(paused.status, "waiting_approval");
    } finally {
      assembly.close();
    }

    // Make this waiting task older than the 41 recent conversations so only the
    // actionable-root rule keeps it inside the cap.
    // 让等待中的任务早于 41 个最近对话，使其只能靠可行动根会话规则留在上限内。
    const db = new DatabaseSync(join(directory, "journal.sqlite3"));
    try {
      db.prepare("UPDATE journal_events SET occurred_at = ? WHERE run_id = ?").run(old, waitingRunId);
    } finally {
      db.close();
    }
  });

  const dashboard = await (await companionFetch(url, token, "/api/dashboard")).json() as {
    sessions: Array<{ id: string; status: string; parentId?: string }>;
  };
  const waitingConversation = dashboard.sessions.find((session) => session.id === "conversation-old-waiting");
  assert.ok(waitingConversation, "the old waiting conversation must survive the row cap");
  assert.equal(waitingConversation?.status, "waiting_approval");
  const waitingTask = dashboard.sessions.find((session) => session.id === waitingRunId);
  assert.equal(waitingTask?.parentId, "conversation-old-waiting");
  assert.equal(waitingTask?.status, "waiting_approval");
});

test("the conversation log is bounded and counts the turns it omitted", async (t) => {
  // The pane shows the newest turns; returning the whole history made one
  // session poll grow without bound.
  // 面板显示最近的回合；返回全部历史会让一次会话轮询无界增长。
  const { url, token, dataDirectory } = await companion(t);
  const at = new Date().toISOString();
  for (let index = 0; index < 61; index += 1) {
    await appendMainAgentTurnRecord(dataDirectory, {
      id: `turn-${index}`,
      text: `第 ${index} 轮`,
      status: "completed",
      startedAt: at,
      completedAt: at,
      reply: `回复 ${index}`,
      conversationId: "conversation-cap",
    });
  }
  const response = await companionFetch(url, token, "/api/sessions/conversation-cap");
  assert.equal(response.status, 200);
  const view = await response.json() as { turns?: Array<{ input: string }>; turnsOmitted?: number };
  assert.equal(view.turns?.length, 60);
  assert.equal(view.turnsOmitted, 1);
  assert.equal(view.turns?.[0]?.input, "第 1 轮");
  assert.equal(view.turns?.[59]?.input, "第 60 轮");
});

test("a spawned run that is no longer visible is reported as hidden, not as a dead link", async (t) => {
  const { url, token, dataDirectory } = await companion(t);
  const at = new Date().toISOString();
  await appendMainAgentTurnRecord(dataDirectory, {
    id: "turn-spawn",
    text: "派发一个任务",
    status: "completed",
    startedAt: at,
    completedAt: at,
    reply: "已派发。",
    conversationId: "conversation-spawn",
  });
  const journal = createJournalStore(dataDirectory);
  try {
    await journal.append({
      type: "main_agent.turn_started",
      payload: { schemaVersion: 1, turnId: "turn-spawn", conversationId: "conversation-spawn", source: "companion", input: "派发一个任务", startedAt: at },
    });
    await journal.append({
      type: "main_agent.turn_completed",
      payload: { schemaVersion: 1, turnId: "turn-spawn", conversationId: "conversation-spawn", status: "completed", reply: "已派发。", startedAt: at, completedAt: at, spawnedRunIds: ["run-missing"] },
    });
  } finally {
    (journal as { close?: () => void }).close?.();
  }
  const response = await companionFetch(url, token, "/api/sessions/conversation-spawn");
  assert.equal(response.status, 200);
  const view = await response.json() as { turns?: Array<{ spawnedRuns: Array<{ id: string; hidden?: boolean }> }> };
  assert.deepEqual(view.turns?.[0]?.spawnedRuns, [{ id: "run-missing", hidden: true }]);
});

test("the main conversation does not absorb another task's turns", async (t) => {
  const { url, token, dataDirectory } = await companion(t);
  const taskAt = new Date(Date.now() - 60_000).toISOString();
  const mainAt = new Date().toISOString();
  await appendMainAgentTurnRecord(dataDirectory, {
    id: "task-secret-turn",
    text: "任务A的秘密",
    status: "completed",
    startedAt: taskAt,
    completedAt: taskAt,
    reply: "任务A完成",
    conversationId: "conversation-a",
  });
  await appendMainAgentTurnRecord(dataDirectory, {
    id: "main-turn",
    text: "主对话的问题",
    status: "completed",
    startedAt: mainAt,
    completedAt: mainAt,
    reply: "主对话的回答",
  });

  const mainView = await (await companionFetch(url, token, "/api/sessions/main-agent-conversation")).json() as {
    messages: Array<{ text: string }>;
  };
  const mainTexts = mainView.messages.map((message) => message.text);
  assert.ok(mainTexts.includes("主对话的问题"));
  assert.ok(mainTexts.includes("主对话的回答"));
  assert.ok(!mainTexts.some((text) => text.includes("任务A")), "another task's turn must not enter the main thread");

  const taskView = await (await companionFetch(url, token, "/api/sessions/conversation-a")).json() as {
    messages: Array<{ text: string }>;
  };
  assert.ok(taskView.messages.some((message) => message.text === "任务A的秘密"));
  assert.ok(!taskView.messages.some((message) => message.text.includes("主对话的问题")));
});

test("a paused task record carries its own approval and step", async (t) => {
  const { url, token, dataDirectory } = await companion(t);
  const assembly = await createRuntimeAssembly({ dataDirectory });
  let runId: string;
  try {
    const { run } = await assembly.runtime.acceptTrigger({ kind: "query", summary: "发送周报", payload: {} });
    runId = run.id;
    await assembly.runtime.attachPlan(runId, {
      summary: "发送周报",
      steps: [{ id: "send", title: "发送", instructions: "发送到外部", risk: "external_side_effect", acceptanceCriteria: ["receipt"], agentId: "worker", requiredCapabilities: ["drafting"] }],
    });
    assert.equal((await assembly.runtime.execute(runId, new StaticAgentRegistry([]))).status, "waiting_approval");
  } finally {
    assembly.close();
  }

  const view = await (await companionFetch(url, token, `/api/sessions/${runId}`)).json() as {
    status: string;
    approvals: Array<{ runId: string; stepId: string; title?: string; description: string }>;
  };
  assert.equal(view.status, "waiting_approval");
  assert.equal(view.approvals.length, 1, "the task record owns the decision");
  assert.equal(view.approvals[0]!.runId, runId);
  assert.equal(view.approvals[0]!.stepId, "send");
  assert.match(String(view.approvals[0]!.title), /发送/);
  assert.match(view.approvals[0]!.description, /外部/);

  // The conversation is not a decision inbox. 对话不是决定收件箱。
  const conversation = await (await companionFetch(url, token, "/api/sessions/main-agent-conversation")).json() as {
    approvals: unknown[];
    reviews?: unknown[];
  };
  assert.deepEqual(conversation.approvals, []);
  assert.deepEqual(conversation.reviews ?? [], []);
});

test("a hidden conversation does not accept a new turn", async (t) => {
  const { url, token, dataDirectory } = await companion(t);
  const at = new Date().toISOString();
  await appendMainAgentTurnRecord(dataDirectory, {
    id: "hidden-turn",
    text: "隐藏前的问题",
    status: "completed",
    startedAt: at,
    completedAt: at,
    reply: "隐藏前的回答",
    conversationId: "conversation-hidden",
  });
  const deleted = await companionFetch(url, token, "/api/sessions/conversation-hidden", { method: "DELETE" });
  assert.equal(deleted.status, 204);
  const response = await companionFetch(url, token, "/api/main-agent/query", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "隐藏后的问题", conversationId: "conversation-hidden" }),
  });
  assert.equal(response.status, 409);
  assert.match((await response.json() as { error: string }).error, /hidden/i);
});

test("a bare run id is refused as a conversation id", async (t) => {
  const { url, token } = await companion(t);
  const response = await companionFetch(url, token, "/api/main-agent/query", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "hello", conversationId: "3f7c2c26-1f6b-4c3e-9f4d-2a1b3c4d5e6f" }),
  });
  assert.equal(response.status, 400);
});

test("a new request is routed to an existing or a new Main Agent", async (t) => {
  const { url, token, dataDirectory } = await companion(t);
  const at = new Date().toISOString();
  await appendMainAgentTurnRecord(dataDirectory, {
    id: "route-turn",
    text: "整理报告",
    status: "completed",
    startedAt: at,
    completedAt: at,
    reply: "已整理。",
    conversationId: "conversation-a",
  });

  const continued = await companionFetch(url, token, "/api/main-agent/route", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "继续刚才的报告", context: { kind: "conversation", id: "conversation-a" } }),
  });
  assert.equal(continued.status, 200);
  const continuedBody = await continued.json() as { decision: string; conversationId: string; source: string };
  assert.equal(continuedBody.decision, "continue");
  assert.equal(continuedBody.conversationId, "conversation-a");
  assert.equal(continuedBody.source, "rule");

  const fresh = await companionFetch(url, token, "/api/main-agent/route", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "做一个完全不同的东西" }),
  });
  assert.equal(fresh.status, 200);
  const freshBody = await fresh.json() as { decision: string; conversationId: string };
  assert.equal(freshBody.decision, "new");
  assert.match(freshBody.conversationId, /^conversation-/);
  assert.notEqual(freshBody.conversationId, "conversation-a");

  const invalid = await companionFetch(url, token, "/api/main-agent/route", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "hello", context: { kind: "other", id: "x" } }),
  });
  assert.equal(invalid.status, 400);

  const journal = createJournalStore(dataDirectory);
  try {
    const routed = (await journal.list()).filter((event) => event.type === "conversation.routed");
    assert.equal(routed.length, 2);
  } finally {
    (journal as { close?: () => void }).close?.();
  }
});

/**
 * Starts a daemon over a clone home that `seed` has already prepared, so a
 * test can put journal events or files in place before the server opens them.
 * 启动一个基于 `seed` 已准备好的 clone home 的 Daemon，使测试能在 Server 打开之前
 * 放好 Journal 事件或文件。
 */
async function companionOver(t: TestContext, seed: (dataDirectory: string) => Promise<void>): Promise<{ url: string; token: string; dataDirectory: string }> {
  const dataDirectory = await mkdtemp(join(tmpdir(), "clone-ai-control-seeded-"));
  const workspacePath = await mkdtemp(join(tmpdir(), "clone-ai-control-seeded-ws-"));
  let server: RunningCompanionServer | undefined;
  t.after(async () => {
    await server?.close();
    await rm(dataDirectory, { recursive: true, force: true });
    await rm(workspacePath, { recursive: true, force: true });
  });
  await seed(dataDirectory);
  server = await startCompanionServer({ port: 0, dataDirectory, workspacePath });
  return { url: server.url, token: server.token, dataDirectory };
}

/**
 * Journals one run that settles in `status`. With `providerId` the run also
 * executes one step on that provider, which gives the audit record an
 * execution with a closed time window.
 * 写入一个以 `status` 落定的 Run。给定 `providerId` 时，Run 还会在该 Provider 上执行一步，
 * 使审计记录带一个时间窗口已闭合的执行。
 */
async function seedFinishedRun(
  dataDirectory: string,
  spec: { runId: string; title: string; status: "completed" | "failed"; providerId?: string },
): Promise<{ startedAt?: string; endedAt: string }> {
  const journal = new SqliteJournalStore(join(dataDirectory, "journal.sqlite3"));
  const taskId = `task-${spec.runId}`;
  try {
    await journal.append({
      type: "trigger.received",
      payload: { id: `trigger-${spec.runId}`, kind: "query", summary: spec.title, payload: { source: "desktop-client" } },
    });
    await journal.append({
      type: "task.created",
      taskId,
      payload: { id: taskId, triggerId: `trigger-${spec.runId}`, title: spec.title, objective: spec.title, acceptanceCriteria: [], createdAt: new Date().toISOString() },
    });
    await journal.append({
      type: "run.created",
      taskId,
      runId: spec.runId,
      payload: { id: spec.runId, taskId, status: "queued", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
    });
    let startedAt: string | undefined;
    if (spec.providerId !== undefined) {
      startedAt = (await journal.append({
        type: "execution.started",
        taskId,
        runId: spec.runId,
        payload: { stepId: `step-${spec.runId}`, adapterId: "worker", providerId: spec.providerId },
      })).occurredAt;
    }
    const settled = await journal.append({
      type: "run.status_changed",
      taskId,
      runId: spec.runId,
      payload: { status: spec.status, ...(spec.status === "failed" ? { reason: "worker exited before answering" } : {}) },
    });
    return { startedAt, endedAt: settled.occurredAt };
  } finally {
    journal.close();
  }
}

const jsonPost = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

test("audit apply and revert each reach their own action", async (t) => {
  // Applying and reverting share one guard and one error path, so a route that
  // reached the wrong action would still answer with the other action's shape.
  // The response key and the configuration both say which one ran.
  // 应用与撤销共用同一道守卫和同一条错误路径，因此走错动作的路由仍会以另一个动作的形状作答。
  // 响应键与配置值共同说明实际运行的是哪一个。
  const { url, token, dataDirectory } = await companionOver(t, async (directory) => {
    await writeFile(join(directory, "audit-review.json"), JSON.stringify({
      generatedAt: new Date().toISOString(),
      summary: "One action.",
      findings: [],
      ai: false,
      actions: [{
        id: "action-model",
        kind: "main-agent-model",
        value: "reviewed-model",
        title: "Main Agent model",
        reason: "The configured model is not installed.",
      }],
    }));
  });
  const configModel = async (): Promise<unknown> => {
    const response = await companionFetch(url, token, "/api/config");
    assert.equal(response.status, 200);
    return (await response.json() as { config: { mainAgentModel?: string } }).config.mainAgentModel;
  };

  const applied = await companionFetch(url, token, "/api/audit/apply", jsonPost({ actionId: "action-model" }));
  assert.equal(applied.status, 200, await applied.clone().text());
  const appliedBody = await applied.json() as { applied?: { to: string }; reverted?: unknown };
  assert.equal(appliedBody.applied?.to, "reviewed-model");
  assert.equal(appliedBody.reverted, undefined);
  assert.equal(await configModel(), "reviewed-model");

  const reverted = await companionFetch(url, token, "/api/audit/revert", jsonPost({ actionId: "action-model" }));
  assert.equal(reverted.status, 200, await reverted.clone().text());
  const revertedBody = await reverted.json() as { applied?: unknown; reverted?: { to: string } };
  assert.equal(revertedBody.applied, undefined);
  assert.equal(revertedBody.reverted?.to, "");
  assert.notEqual(await configModel(), "reviewed-model");
});

test("labelling a run reloads its record without consulting the usage gateway", async (t) => {
  // The label response only has to show the verdict on the row. Gateway usage
  // is fetched from another process with a timeout; the audit list accepts
  // that wait, a click does not.
  // 标注响应只需在行上显示判定。网关用量要带超时地从另一个进程拉取；审计列表可以接受
  // 这次等待，一次点击不行。
  let gatewayRequests = 0;
  let usageRowTime = "";
  const gateway = createServer((request, response) => {
    gatewayRequests += 1;
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ rows: [{ t: usageRowTime, agent: "codex", status: 200, in: 10, out: 5 }] }));
  });
  await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
  const address = gateway.address();
  if (address === null || typeof address === "string") throw new Error("The fake gateway did not bind a port.");
  const savedEndpoint = process.env.MAGPIE_GATEWAY_URL;
  process.env.MAGPIE_GATEWAY_URL = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    gateway.closeAllConnections?.();
    await new Promise<void>((resolve) => gateway.close(() => resolve()));
    if (savedEndpoint === undefined) delete process.env.MAGPIE_GATEWAY_URL;
    else process.env.MAGPIE_GATEWAY_URL = savedEndpoint;
  });
  const { url, token } = await companionOver(t, async (directory) => {
    const window = await seedFinishedRun(directory, { runId: "run-labelled", title: "整理周报", status: "completed", providerId: "codex-cli" });
    assert.ok(window.startedAt !== undefined, "the seeded run must have executed a step");
    usageRowTime = window.startedAt;
  });

  const labelled = await companionFetch(url, token, "/api/audit/run-labelled/label", jsonPost({ verdict: "pass", note: "done" }));
  assert.equal(labelled.status, 200, await labelled.clone().text());
  const record = (await labelled.json() as { record: { executions: Array<{ gatewayUsage?: unknown }> } }).record;
  assert.equal(record.executions[0]?.gatewayUsage, undefined);
  assert.equal(gatewayRequests, 0, "a label must not wait on the gateway");

  // The same run does carry usage once the audit list, which opts in, reads it.
  // 同一个 Run 在选择拉取用量的审计列表里确实带上用量。
  const listed = await companionFetch(url, token, "/api/audit");
  assert.equal(listed.status, 200);
  const listedRecord = (await listed.json() as { records: Array<{ executions: Array<{ gatewayUsage?: { calls?: number } }> }> }).records[0];
  assert.equal(listedRecord?.executions[0]?.gatewayUsage?.calls, 1);
  assert.equal(gatewayRequests, 1);
});

test("the audit export is a download and the audit list stays JSON", async (t) => {
  // Both are GET /api/audit… routes; an export that swallowed the list, or a
  // list that swallowed the export, would hand the owner a file where they
  // expected a page or the reverse.
  // 两者都是 GET /api/audit… 路由；导出吞掉列表、或列表吞掉导出，都会把文件递给想要页面的人，
  // 或者反过来。
  const { url, token } = await companionOver(t, async (directory) => {
    await seedFinishedRun(directory, { runId: "run-export", title: "导出审计", status: "completed" });
  });

  const exported = await companionFetch(url, token, "/api/audit/export");
  assert.equal(exported.status, 200);
  assert.match(exported.headers.get("content-type") ?? "", /application\/x-ndjson/);
  assert.match(exported.headers.get("content-disposition") ?? "", /^attachment;/);
  const lines = (await exported.text()).trim().split("\n");
  assert.deepEqual(lines.map((line) => (JSON.parse(line) as { runId: string }).runId), ["run-export"]);

  const listed = await companionFetch(url, token, "/api/audit");
  assert.equal(listed.status, 200);
  assert.match(listed.headers.get("content-type") ?? "", /application\/json/);
  assert.equal(listed.headers.get("content-disposition"), null);
  const body = await listed.json() as { summary: unknown; records: Array<{ runId: string }> };
  assert.deepEqual(body.records.map((record) => record.runId), ["run-export"]);
  assert.notEqual(body.summary, undefined);
});

test("the context view answers only its own route", async (t) => {
  // /api/context is one exact match in a long chain of them. Flipped, every
  // unknown GET would open the owner's context instead of a 404, and the
  // context request itself would fall through.
  // /api/context 是一长串精确匹配中的一条。一旦翻转，每个未知 GET 都会打开所有者的上下文
  // 而不是 404，而上下文请求本身却会落空。
  const { url, token } = await companion(t);

  const context = await companionFetch(url, token, "/api/context");
  assert.equal(context.status, 200);
  const view = await context.json() as { directory: string; conversations: unknown[] };
  assert.equal(typeof view.directory, "string");
  assert.ok(view.directory.length > 0);
  assert.deepEqual(view.conversations, []);

  const missing = await companionFetch(url, token, "/api/nothing-here");
  assert.equal(missing.status, 404);
  assert.equal((await missing.json() as { error: string }).error, "The local companion endpoint was not found.");
});

test("only failed tasks are grouped as duplicates; finished tasks each keep a row", async (t) => {
  // Grouping exists for a legacy loop that re-created the same failed task.
  // Two tasks that both finished are two results the owner asked for; merging
  // them would hide one behind a count.
  // 聚合是为旧版本反复重建同一失败任务的循环而设。两个都完成的任务是所有者要的两份结果；
  // 合并会把其中一个藏进计数里。
  const { url, token } = await companionOver(t, async (directory) => {
    await seedFinishedRun(directory, { runId: "run-done-a", title: "整理周报", status: "completed" });
    await seedFinishedRun(directory, { runId: "run-done-b", title: "整理周报", status: "completed" });
    await seedFinishedRun(directory, { runId: "run-failed-a", title: "发送日报", status: "failed" });
    await seedFinishedRun(directory, { runId: "run-failed-b", title: "发送日报", status: "failed" });
  });
  const response = await companionFetch(url, token, "/api/dashboard");
  assert.equal(response.status, 200);
  const sessions = (await response.json() as { sessions: Array<{ id: string; status: string }> }).sessions;
  const ids = sessions.map((session) => session.id);
  assert.equal(sessions.find((session) => session.id === "run-done-a")?.status, "completed");
  assert.equal(sessions.find((session) => session.id === "run-done-b")?.status, "completed");
  assert.equal(ids.filter((id) => id === "run-failed-a" || id === "run-failed-b").length, 1);
});

test("a run the owner cancelled while it awaited review drops the review from its subagent row", async (t) => {
  // The row offers accept/reject only while the run is waiting_review and the
  // verification still needs the owner. A cancelled run keeps its last
  // verification record; offering a decision on finished work is a decision
  // about nothing.
  // 只有 Run 处于 waiting_review 且验证仍需要所有者时，行才提供接受/拒绝。被取消的 Run 保留
  // 最后一条验证记录；对已结束的工作提供决定，是对空白的决定。
  const RUN_ID = "run-review-cancel";
  const SUBAGENT_ID = "agent-review-cancel";
  const CONVERSATION_ID = "main-agent-conversation";
  const { url, token, dataDirectory } = await companionOver(t, async (directory) => {
    const journal = new SqliteJournalStore(join(directory, "journal.sqlite3"));
    try {
      await journal.append({
        type: "trigger.received",
        payload: { id: "trigger-review-cancel", kind: "query", summary: "准备本地交付物", payload: { source: "main-agent", conversationId: CONVERSATION_ID } },
      });
      await journal.append({
        type: "task.created",
        taskId: "task-review-cancel",
        payload: { id: "task-review-cancel", triggerId: "trigger-review-cancel", title: "准备本地交付物", objective: "准备本地交付物", acceptanceCriteria: [], createdAt: "2026-11-24T00:00:01.000Z" },
      });
      await journal.append({
        type: "run.created",
        taskId: "task-review-cancel",
        runId: RUN_ID,
        payload: { id: RUN_ID, taskId: "task-review-cancel", status: "waiting_review", createdAt: "2026-11-24T00:00:02.000Z", updatedAt: "2026-11-24T00:00:05.000Z" },
      });
      await journal.append({
        type: "subagent.dispatched",
        taskId: "task-review-cancel",
        runId: RUN_ID,
        payload: { id: SUBAGENT_ID, runId: RUN_ID, stepId: "step-review", workOrderId: "order-review", agentId: "native-worker", providerId: "native", role: "worker", title: "准备本地交付物", status: "completed", attempt: 1, startedAt: "2026-11-24T00:00:03.000Z", updatedAt: "2026-11-24T00:00:04.000Z" },
      });
      await journal.append({
        type: "verification.completed",
        taskId: "task-review-cancel",
        runId: RUN_ID,
        payload: { runId: RUN_ID, passed: false, needsReview: true, unverifiedCriteria: ["summary.md"], summary: "The promised artifact is missing: summary.md. The owner decides.", checkedEvidenceIds: [], createdAt: "2026-11-24T00:00:05.000Z" },
      });
    } finally {
      journal.close();
    }
  });
  type View = { subagents: Array<{ id: string; review?: { runId: string } }>; reviews: unknown[] };
  const read = async (): Promise<View> => {
    const response = await companionFetch(url, token, `/api/sessions/${CONVERSATION_ID}`);
    assert.equal(response.status, 200);
    return await response.json() as View;
  };

  const waiting = await read();
  assert.equal(waiting.subagents[0]?.id, SUBAGENT_ID);
  assert.equal(waiting.subagents[0]?.review?.runId, RUN_ID);

  // Cancelling resolves the configured workers first; the run is not
  // executing, so a placeholder native endpoint is enough and nothing is
  // called.
  // 取消前会先解析已配置的 Worker；Run 并未在执行，因此占位的 native 端点就够了，
  // 什么都不会被调用。
  pinEnv(t, { CLONE_AI_NATIVE_MODEL: "test-model", CLONE_AI_NATIVE_BASE_URL: "http://127.0.0.1:9" });
  const cancelled = await companionFetch(url, token, `/api/runs/${RUN_ID}/cancel`, { method: "POST" });
  assert.equal(cancelled.status, 200, await cancelled.clone().text());
  assert.equal((await cancelled.json() as { status: string }).status, "cancelled");

  const after = await read();
  assert.equal(after.subagents[0]?.id, SUBAGENT_ID);
  assert.equal(after.subagents[0]?.review, undefined);
  assert.deepEqual(after.reviews, []);
  // The journal still holds the verification that needed the owner; only the
  // run's state moved on.
  // Journal 中仍留着需要所有者的验证记录；变的只是 Run 的状态。
  const events = await createJournalStore(dataDirectory).list();
  const verification = events.find((event) => event.type === "verification.completed");
  assert.equal((verification?.payload as { needsReview?: boolean }).needsReview, true);
});

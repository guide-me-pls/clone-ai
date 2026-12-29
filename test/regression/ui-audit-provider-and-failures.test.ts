/**
 * The audit overview compares only providers the runtime still registers and
 * localizes failure-category codes for Chinese users without changing Journal
 * values. 审计总览只对比运行时仍注册的 Provider，并为中文用户本地化失败类别，
 * 同时不改动 Journal 原始值。
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";

import { startCompanionServer, type RunningCompanionServer } from "../../src/companion-server.ts";
import { companionFetch } from "../helpers/companion-api.ts";

const readAudit = (): Promise<string> => readFile(join(process.cwd(), "apps", "desktop", "ui", "audit.js"), "utf8");

function auditSummary() {
  return {
    runs: 47,
    byStatus: { completed: 26, failed: 20, cancelled: 1 },
    passRate: 26 / 46,
    averageDurationMs: 113_000,
    totals: { costUsd: 0, inputTokens: 0, outputTokens: 0, gatewayErrors: 0 },
    byDay: Array.from({ length: 14 }, (_, index) => ({
      day: `2026-12-${String(15 + index).padStart(2, "0")}`,
      completed: 0,
      failed: 0,
      other: 0,
    })),
    byFailureStage: { execution: 14, unknown: 9, verification: 5, policy: 2, cancelled: 1 },
    byFailureCategory: { no_artifact: 6, budget_exceeded: 2 },
    byProvider: {
      "claude-code": { runs: 1, failed: 1, completed: 0, medianDurationMs: 1_700, costUsd: 0, gatewayErrors: 0 },
      "codex-cli": { runs: 4, failed: 4, completed: 0, medianDurationMs: 1_500, costUsd: 0, gatewayErrors: 0 },
      native: { runs: 42, failed: 20, completed: 22, medianDurationMs: 113_000, costUsd: 0, gatewayErrors: 0 },
    },
    evaluation: { labeled: 0, unlabeledFinished: 0, agree: 0, falsePass: 0, falseFail: 0, agreement: null },
  };
}

function renderOverview(audit: string, payload: unknown): string {
  const topStart = audit.indexOf("const esc =");
  const topEnd = audit.indexOf("async function load()", topStart);
  const chartStart = audit.indexOf("function dayChart", topEnd);
  const chartEnd = audit.indexOf("function runRow(", chartStart);
  assert.ok(topStart >= 0 && topEnd > topStart, "audit helper block must exist");
  assert.ok(chartStart >= 0 && chartEnd > chartStart, "overview block must exist");
  const source = `${audit.slice(topStart, topEnd)}\n${audit.slice(chartStart, chartEnd)}\nstate.data = payload; overview()`;
  return runInNewContext(source, { payload, window: {} }) as string;
}

test("the audit overview hides retired providers and shows Chinese failure categories", async () => {
  const audit = await readAudit();
  const html = renderOverview(audit, {
    summary: auditSummary(),
    records: [],
    activeProviders: ["native"],
  });

  assert.match(html, /<b>内置 Agent<\/b>/);
  assert.doesNotMatch(html, /<b>native<\/b>/);
  assert.doesNotMatch(html, /claude-code/);
  assert.doesNotMatch(html, /codex-cli/);
  assert.match(html, /未生成产物/);
  assert.match(html, /超出预算/);
  assert.doesNotMatch(html, /au-hbar-label">no_artifact</);
  assert.doesNotMatch(html, /au-hbar-label">budget_exceeded</);
  assert.match(audit, /providerLabel\(p\)/);
  assert.match(audit, /providersOf\(r\)\.map\(providerLabel\)/);
});

test("failure categories map to Chinese labels everywhere in the audit and unknown keys survive", async () => {
  const audit = await readAudit();
  const topStart = audit.indexOf("const esc =");
  const topEnd = audit.indexOf("async function load()", topStart);
  assert.ok(topStart >= 0 && topEnd > topStart, "audit helper block must exist");
  const helper = runInNewContext(
    `${audit.slice(topStart, topEnd)}; ({ failureCategoryLabel })`,
    { window: {} },
  ) as { failureCategoryLabel: (category: string | undefined) => string | undefined };

  const expected: Record<string, string> = {
    launch_failed: "启动失败",
    timeout: "超时",
    aborted: "已中止",
    nonzero_exit: "进程异常退出",
    no_artifact: "未生成产物",
    missing_credential: "缺少凭据",
    missing_input: "缺少输入",
    permission_denied: "权限不足",
    network: "网络错误",
    partial_side_effect: "部分生效",
    unexpected_side_effect: "意外改动",
    recovery_blocked: "无法安全恢复",
    budget_exceeded: "超出预算",
    no_progress: "没有进展",
    unknown: "未知原因",
  };
  for (const [key, label] of Object.entries(expected)) {
    assert.equal(helper.failureCategoryLabel(key), label, `${key} should have a Chinese label`);
  }
  assert.equal(helper.failureCategoryLabel("owner_custom_category"), "owner_custom_category");

  // Every render path uses the display helper; raw record/export values are untouched.
  // 每个渲染路径都走显示 helper；原始记录与导出值保持不变。
  assert.match(audit, /hbars\(s\.byFailureCategory, FAILURE_CATEGORY\)/);
  assert.match(audit, /failureCategoryLabel\(r\.outcome\.failureCategory\)/);
  assert.match(audit, /failureCategoryLabel\(e\.failure\.category\)/);
});

test("the runs provider filter only offers active providers", async () => {
  const audit = await readAudit();
  const start = audit.indexOf("function runs()");
  const end = audit.indexOf("function stages(", start);
  assert.ok(start >= 0 && end > start, "runs view must exist");
  const source = audit.slice(start, end);
  assert.match(source, /\.filter\(isActiveProvider\)/);
});

test("the audit API tells the UI which providers are active", async (t) => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "clone-audit-active-providers-"));
  const workspacePath = await mkdtemp(join(tmpdir(), "clone-audit-active-providers-ws-"));
  let server: RunningCompanionServer | undefined;
  t.after(async () => {
    await server?.close();
    await rm(dataDirectory, { recursive: true, force: true });
    await rm(workspacePath, { recursive: true, force: true });
  });
  server = await startCompanionServer({ port: 0, dataDirectory, workspacePath });
  const response = await companionFetch(server.url, server.token, "/api/audit");
  assert.equal(response.status, 200);
  const body = await response.json() as { activeProviders?: string[] };
  assert.deepEqual(body.activeProviders, ["native"]);
});

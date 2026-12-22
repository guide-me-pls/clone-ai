/**
 * Owner-facing health view over measured runtime facts.
 *
 * Health is not a score. It names the journal, queue, latency, token/cost and
 * recovery facts that already exist, and marks a check degraded only when the
 * measured value crosses a stated threshold. Missing samples stay unknown.
 *
 * 面向所有者的健康视图，建立在实测运行时事实之上。
 *
 * 健康不是分数。它点出已经存在的 Journal、队列、延迟、token/成本与恢复事实，只在实测值
 * 越过明确阈值时标记为降级。没有样本时保持未知。
 */
import type { RecoveryMetrics, RunMetrics, UsageMetrics } from "../observability/run-metrics.ts";
import type { ProductReadiness } from "./readiness.ts";
import type { ProductLocale } from "./starter-scenarios.ts";

export interface HealthPayload {
  ok: boolean;
  pid: number;
  uptimeMs: number;
  journal: "ok" | "error";
  queue: {
    inFlight: number;
    waiting: number;
    limit: number;
  };
  runs: RunMetrics;
  usage: UsageMetrics;
  recovery: RecoveryMetrics;
}

export type HealthTone = "ok" | "warn" | "bad" | "muted";

export interface HealthMetric {
  id: "journal" | "first-token" | "tokens" | "cost" | "queue" | "recovery" | "runs" | "readiness";
  label: string;
  value: string;
  detail: string;
  tone: HealthTone;
}

export interface HealthCheck {
  id: string;
  label: string;
  status: "pass" | "degraded" | "blocked" | "unknown";
  tone: HealthTone;
  detail: string;
}

export interface HealthView {
  status: "ok" | "degraded" | "blocked";
  headline: string;
  generatedAt: string;
  metrics: HealthMetric[];
  checks: HealthCheck[];
}

export interface HealthViewOptions {
  locale?: ProductLocale;
  readiness?: ProductReadiness;
  now?: string;
}

const TTFT_DEGRADED_MS = 5_000;
const RECOVERY_DEGRADED_RATE = 0.8;

/** Build the owner-facing health view. 构建面向所有者的健康视图。 */
export function buildHealthView(health: HealthPayload, options: HealthViewOptions = {}): HealthView {
  const locale = options.locale ?? "zh-CN";
  const zh = locale === "zh-CN";
  const readiness = options.readiness;
  const recoveryRate = health.recovery.successRate;
  const queuePressure = health.queue.limit > 0
    && (health.queue.waiting > health.queue.limit || health.queue.inFlight > health.queue.limit);
  const ttftDegraded = health.usage.firstTokenMs.p95 !== null && health.usage.firstTokenMs.p95 > TTFT_DEGRADED_MS;
  const recoveryDegraded = recoveryRate !== null && recoveryRate < RECOVERY_DEGRADED_RATE;
  const readinessBlocked = readiness !== undefined && !readiness.ready;
  const blocked = !health.ok || health.journal === "error";
  const degraded = !blocked && (queuePressure || ttftDegraded || recoveryDegraded || readinessBlocked);
  const status: HealthView["status"] = blocked ? "blocked" : degraded ? "degraded" : "ok";
  const headline = blocked
    ? (zh ? "运行时需要处理" : "Runtime needs attention")
    : degraded
      ? (zh ? "运行时可用，但有降级项" : "Runtime is usable with degraded checks")
      : (zh ? "运行时正常" : "Runtime is healthy");

  const metrics: HealthMetric[] = [
    {
      id: "journal",
      label: zh ? "Journal" : "Journal",
      value: health.journal === "ok" ? (zh ? "可读" : "readable") : (zh ? "不可读" : "unreadable"),
      detail: health.ok ? (zh ? "持久化状态可读取" : "Durable state is readable") : (zh ? "健康检查未通过" : "Health check failed"),
      tone: health.journal === "ok" ? "ok" : "bad",
    },
    {
      id: "first-token",
      label: zh ? "首字延迟" : "First token",
      value: health.usage.firstTokenMs.samples === 0
        ? "—"
        : `${formatMs(health.usage.firstTokenMs.p50)} / ${formatMs(health.usage.firstTokenMs.p95)}`,
      detail: health.usage.firstTokenMs.samples === 0
        ? (zh ? "还没有样本" : "No samples yet")
        : (zh ? `p50 / p95 · ${health.usage.firstTokenMs.samples} 个样本` : `p50 / p95 · ${health.usage.firstTokenMs.samples} samples`),
      tone: health.usage.firstTokenMs.samples === 0 ? "muted" : ttftDegraded ? "warn" : "ok",
    },
    {
      id: "tokens",
      label: zh ? "Token 总量" : "Tokens",
      value: formatNumber(health.usage.totalTokens),
      detail: zh
        ? `${formatNumber(health.usage.modelCalls)} 次模型调用 · ${formatNumber(health.usage.records)} 条用量记录`
        : `${formatNumber(health.usage.modelCalls)} model calls · ${formatNumber(health.usage.records)} usage records`,
      tone: health.usage.records === 0 ? "muted" : "ok",
    },
    {
      id: "cost",
      label: zh ? "网关成本" : "Gateway cost",
      value: formatUsd(health.usage.totalCostUsd),
      detail: health.usage.records === 0
        ? (zh ? "还没有可计费记录" : "No billable records yet")
        : (zh ? "来自 usage.recorded 的累计值" : "Accumulated from usage.recorded"),
      tone: health.usage.records === 0 ? "muted" : "ok",
    },
    {
      id: "queue",
      label: zh ? "并发队列" : "Queue",
      value: `${health.queue.inFlight} / ${health.queue.limit}`,
      detail: zh ? `等待 ${health.queue.waiting} 个回合` : `${health.queue.waiting} waiting turns`,
      tone: queuePressure ? "warn" : "ok",
    },
    {
      id: "recovery",
      label: zh ? "恢复成功率" : "Recovery rate",
      value: recoveryRate === null ? "—" : formatPercent(recoveryRate),
      detail: zh
        ? `${health.recovery.decisions} 次决策 · 重跑 ${health.recovery.rerun} · 对账 ${health.recovery.reconciled} · 阻塞 ${health.recovery.blocked}`
        : `${health.recovery.decisions} decisions · rerun ${health.recovery.rerun} · reconciled ${health.recovery.reconciled} · blocked ${health.recovery.blocked}`,
      tone: recoveryRate === null ? "muted" : recoveryDegraded ? "warn" : "ok",
    },
    {
      id: "runs",
      label: zh ? "已结束 Run" : "Terminal runs",
      value: formatNumber(health.runs.terminalCount),
      detail: health.runs.averageDurationMs === null
        ? (zh ? "还没有终态 Run" : "No terminal runs yet")
        : (zh ? `平均耗时 ${formatMs(health.runs.averageDurationMs)}` : `Average ${formatMs(health.runs.averageDurationMs)}`),
      tone: health.runs.terminalCount === 0 ? "muted" : "ok",
    },
    {
      id: "readiness",
      label: zh ? "产品就绪" : "Product readiness",
      value: readiness === undefined
        ? (zh ? "未运行" : "Not run")
        : readiness.ready
          ? (zh ? "READY" : "READY")
          : (zh ? "NOT READY" : "NOT READY"),
      detail: readiness === undefined
        ? (zh ? "运行 npm run product:check 生成记录" : "Run npm run product:check to write a record")
        : readiness.blockers.length === 0
          ? (zh ? `检查于 ${readiness.checkedAt}` : `Checked at ${readiness.checkedAt}`)
          : redactHealthText(readiness.blockers.slice(0, 3).join(" · ")),
      tone: readiness === undefined ? "muted" : readiness.ready ? "ok" : "bad",
    },
  ];

  const checks: HealthCheck[] = [
    check("journal", zh ? "Journal 可读" : "Journal readable", health.journal === "ok" ? "pass" : "blocked", health.journal === "ok" ? "ok" : "bad", health.journal === "ok" ? (zh ? "持久化状态已读取" : "Durable state was read") : (zh ? "无法读取 Journal" : "Journal could not be read")),
    check("queue", zh ? "队列未超限" : "Queue within limit", queuePressure ? "degraded" : "pass", queuePressure ? "warn" : "ok", `${health.queue.inFlight} / ${health.queue.limit} · ${health.queue.waiting} waiting`),
    check("ttft", zh ? "首字延迟" : "First-token latency", health.usage.firstTokenMs.samples === 0 ? "unknown" : ttftDegraded ? "degraded" : "pass", health.usage.firstTokenMs.samples === 0 ? "muted" : ttftDegraded ? "warn" : "ok", health.usage.firstTokenMs.p95 === null ? (zh ? "没有样本" : "No samples") : `p95 ${formatMs(health.usage.firstTokenMs.p95)}`),
    check("recovery", zh ? "恢复成功率" : "Recovery success", recoveryRate === null ? "unknown" : recoveryDegraded ? "degraded" : "pass", recoveryRate === null ? "muted" : recoveryDegraded ? "warn" : "ok", recoveryRate === null ? (zh ? "没有重跑样本" : "No requeued samples") : formatPercent(recoveryRate)),
    check("readiness", zh ? "产品门禁" : "Product gate", readiness === undefined ? "unknown" : readiness.ready ? "pass" : "blocked", readiness === undefined ? "muted" : readiness.ready ? "ok" : "bad", readiness === undefined ? (zh ? "尚未运行" : "Not run") : readiness.ready ? (zh ? "全部必需检查通过" : "All required checks passed") : `${readiness.blockers.length} ${zh ? "个阻塞项" : "blockers"}`),
  ];

  return {
    status,
    headline,
    generatedAt: options.now ?? new Date().toISOString(),
    metrics,
    checks,
  };
}

function check(id: string, label: string, status: HealthCheck["status"], tone: HealthTone, detail: string): HealthCheck {
  return { id, label, status, tone, detail };
}

function formatMs(value: number | null): string {
  if (value === null) return "—";
  if (value < 1_000) return `${Math.round(value)} ms`;
  return `${(value / 1_000).toFixed(1)} s`;
}

function formatNumber(value: number): string {
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(value);
}

function formatUsd(value: number): string {
  if (value === 0) return "$0";
  if (value < 0.01) return `$${value.toFixed(4)}`;
  return `$${value.toFixed(2)}`;
}

function formatPercent(value: number): string {
  return `${Math.round(value * 100)}%`;
}

function redactHealthText(value: string): string {
  return value.replace(/(?:\/Users\/[^/\s]+|\/home\/[^/\s]+|\/private\/[^\s]+|\/var\/[^\s]+|\/tmp\/[^\s]+|[A-Za-z]:\\[^\s]+)/g, "<path>");
}

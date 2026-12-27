/**
 * Opt-in unattended autonomy controller with real-time cost/action circuit breakers.
 * Token usage is metered for diagnostics only and never trips the breaker.
 * 可选开启的无人值守自治控制器：带实时费用/次数预算熔断，达到上限自动关闭并停止后续消耗。
 * token 用量只作计量展示，不会触发熔断。
 */
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import { readJsonFile, writeJsonAtomic } from "../config/json-file.ts";
import { createJournalStore } from "../core/sqlite-journal.ts";
import type { OpportunityCard } from "../opportunity/opportunity.ts";
import { LiveUsageMeter } from "./live-meter.ts";
import { estimateTokenCostUsd, normalizePricingTable, type PricingTable } from "./pricing.ts";

const CONFIG_FILE = "autonomy.json";
const HOUR_MS = 3600_000;
const DAY_MS = 24 * HOUR_MS;
const OPPORTUNITY_RETRY_COOLDOWN_MS = 10 * 60_000;
// Conservative action cues shared with the deterministic planner: a card whose
// text suggests an external or irreversible action is never accepted unattended.
// 与确定性规划器一致的保守动作线索：文本暗示外部或不可逆动作的卡片绝不自动领取。
const RISKY_OPPORTUNITY_TEXT = /外部|不可逆|外部系统|\bexternal\b|\birreversible\b|发送|发给|发布|提交|上传|预订|购买|支付|付款|下单|邀请|创建日程|删除|清空|\b(?:send|publish|submit|upload|book|buy|pay|purchase|delete|remove)\b/i;

/**
 * Pick the first opportunity card that unattended mode may safely accept on
 * its own: a proposed local read-only preparation with no external or
 * irreversible cue. Never accepts owner-approval or write cards.
 * 选出无人值守可自行安全领取的第一张机会卡：已提出的本地只读准备，且无外部/不可逆线索。
 * 绝不领取需要所有者批准或写入的卡片。
 */
export function selectSafeOpportunityCard(
  cards: readonly unknown[],
  skipIds: ReadonlySet<string> = new Set(),
): OpportunityCard | undefined {
  for (const raw of cards) {
    if (raw === null || typeof raw !== "object") continue;
    const card = raw as Partial<OpportunityCard>;
    if (typeof card.id !== "string" || card.id.length === 0) continue;
    if (skipIds.has(card.id)) continue;
    if (card.status !== "proposed") continue;
    if (card.requiredAuthority !== "prepare_auto") continue;
    if (card.risk !== "read_only") continue;
    if (card.source === "failed_task") continue;
    const text = [card.title, card.whyNow, card.proposedResult]
      .filter((part): part is string => typeof part === "string")
      .join("\n");
    if (RISKY_OPPORTUNITY_TEXT.test(text)) continue;
    return card as OpportunityCard;
  }
  return undefined;
}

export interface AutonomyConfig {
  /** Master unattended switch. Default OFF so the owner never burns tokens unexpectedly. 无人值守总开关，默认关闭保护钱包。 */
  enabled: boolean;
  /** Auto-approve reversible_write steps only (external/irreversible always require human). 仅自动批准本地可逆步骤；外部副作用/不可逆仍需人工。 */
  autoApproveReversible: boolean;
  /** Auto-accept `waiting_review` ONLY when red-to-green proof passed. Default OFF. 仅当红绿回放已通过时自动接受复核（默认关闭）。 */
  autoAcceptReview: boolean;
  /** Accept safe local (prepare_auto + read_only) opportunity cards while budget is below the warning threshold. 预算低于告警阈值时自动领取安全的本地只读机会卡。 */
  autoAcceptOpportunities: boolean;
  /** Background self-repair lane runs on failed traces. Default OFF (token heavy). 后台自动自修复（默认关闭，极耗 Token）。 */
  autoRepairFailures: boolean;
  /** Allow escalating worker reasoning effort to high when stuck and budget < 80%. 卡壳时自动提升推理强度（预算 >80% 自动暂停）。 */
  adaptiveEscalation: boolean;
  /** Rolling window length in hours. 预算滚动窗口时长（小时）。 */
  windowHours: number;
  /** Hard estimated USD cost ceiling per window. 窗口估算美元费用硬上限。 */
  maxCostUsdPerWindow: number;
  /** Max unattended-triggered actions per window. 窗口内自治触发动作次数上限。 */
  maxRunsPerWindow: number;
}

export const DEFAULT_AUTONOMY_CONFIG: AutonomyConfig = {
  enabled: false,
  autoApproveReversible: true,
  autoAcceptReview: false,
  autoAcceptOpportunities: true,
  autoRepairFailures: false,
  adaptiveEscalation: true,
  windowHours: 24,
  maxCostUsdPerWindow: 5,
  maxRunsPerWindow: 50,
};

export interface AutonomyBudgetStatus {
  tripped: boolean;
  warning: boolean;
  autoDisabledReason?: string;
  windowStartedAtMs: number;
  windowEndsAtMs: number;
  /** Observed tokens in the window (telemetry only; there is no token ceiling). 窗口内观察到的 token（仅展示，无上限）。 */
  usedTokens: number;
  usedCostUsd: number;
  maxCostUsd: number;
  usedRuns: number;
  maxRuns: number;
  costRatio: number;
  runRatio: number;
  usageRatio: number;
}

export interface AutonomyStatus {
  enabled: boolean;
  config: AutonomyConfig;
  budget: AutonomyBudgetStatus;
  stats: { approvalsAuto: number; reviewsAuto: number; opportunitiesAuto: number; escalations: number };
  recentActions: Array<{ at: string; kind: string; detail: string }>;
}

interface PersistedAutonomyState extends Partial<AutonomyConfig> {
  windowStartedAtMs?: number;
  tripped?: boolean;
  autoDisabledReason?: string;
  actionsThisWindow?: number;
  approvalsAuto?: number;
  reviewsAuto?: number;
  opportunitiesAuto?: number;
  escalations?: number;
  recentActions?: Array<{ at: string; kind: string; detail: string }>;
  autoApprovedRunIds?: string[];
  autoAcceptedOpportunityIds?: string[];
}

function positiveFinite(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= min ? Math.min(max, Math.floor(value)) : fallback;
}

function positiveUsd(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.min(1_000_000, value) : fallback;
}

function normalizeConfig(raw: Partial<PersistedAutonomyState> | undefined): AutonomyConfig {
  return {
    enabled: raw?.enabled === true,
    autoApproveReversible: raw?.autoApproveReversible !== false,
    autoAcceptReview: raw?.autoAcceptReview === true,
    autoAcceptOpportunities: raw?.autoAcceptOpportunities !== false,
    autoRepairFailures: raw?.autoRepairFailures === true,
    adaptiveEscalation: raw?.adaptiveEscalation !== false,
    windowHours: positiveFinite(raw?.windowHours, DEFAULT_AUTONOMY_CONFIG.windowHours, 1, 168),
    maxCostUsdPerWindow: positiveUsd(raw?.maxCostUsdPerWindow, DEFAULT_AUTONOMY_CONFIG.maxCostUsdPerWindow),
    maxRunsPerWindow: positiveFinite(raw?.maxRunsPerWindow, DEFAULT_AUTONOMY_CONFIG.maxRunsPerWindow, 1, 100_000),
  };
}

function configPath(dataDirectory: string): string {
  return join(dataDirectory, CONFIG_FILE);
}

export async function loadAutonomyConfig(dataDirectory: string): Promise<AutonomyConfig> {
  try {
    const raw = await readJsonFile<PersistedAutonomyState>(configPath(dataDirectory));
    return normalizeConfig(raw);
  } catch {
    return { ...DEFAULT_AUTONOMY_CONFIG };
  }
}

async function readPersisted(dataDirectory: string): Promise<PersistedAutonomyState> {
  try {
    const raw = await readJsonFile<PersistedAutonomyState>(configPath(dataDirectory));
    return raw && typeof raw === "object" ? raw : {};
  } catch {
    return {};
  }
}

async function writePersisted(dataDirectory: string, next: PersistedAutonomyState): Promise<void> {
  await mkdir(dataDirectory, { recursive: true });
  // The token ceiling was removed; drop any legacy copy still sitting in autonomy.json.
  // token 上限已移除；写入时顺手丢弃旧 autonomy.json 里残留的同名字段。
  const clean: PersistedAutonomyState = { ...next };
  delete (clean as { maxTokensPerWindow?: unknown }).maxTokensPerWindow;
  await writeJsonAtomic(configPath(dataDirectory), clean);
}

export async function saveAutonomyConfig(dataDirectory: string, config: AutonomyConfig): Promise<void> {
  const prev = await readPersisted(dataDirectory);
  await writePersisted(dataDirectory, { ...prev, ...normalizeConfig(config) });
}

export interface AutonomyControllerOptions {
  dataDirectory: string;
  /** Perform approve/review/cancel actions over loopback HTTP against the live daemon. 通过回环 HTTP 对运行中的守护进程执行批准/复核/取消。 */
  apiBaseUrl?: () => string | undefined;
  apiToken?: string;
  cancelRun?: (runId: string) => Promise<void>;
  listActiveUnattendedRuns?: () => Promise<string[]>;
  pricingTable?: PricingTable;
  fetchImpl?: typeof fetch;
}

export class AutonomyController {
  readonly #options: AutonomyControllerOptions;
  readonly #meter: LiveUsageMeter;
  #pricing: PricingTable = {};
  #timer: ReturnType<typeof setInterval> | undefined;
  #ticking = false;
  #fetchingPricing = false;
  #internalWindowStartedAtMs = Date.now();
  #inFlight = new Set<string>();
  #inFlightOpportunities = new Set<string>();
  #handledApprovals = new Map<string, number>();
  #handledOpportunities = new Map<string, number>();
  #lastModelCallCheckAt = 0;
  #lastModelCallBlocked: string | undefined;

  constructor(options: AutonomyControllerOptions) {
    this.#options = options;
    this.#meter = new LiveUsageMeter(options.dataDirectory);
    if (options.pricingTable !== undefined) this.#pricing = { ...options.pricingTable };
  }

  async start(options: { runTimer?: boolean } = {}): Promise<void> {
    const persisted = await readPersisted(this.#options.dataDirectory);
    const config = normalizeConfig(persisted);
    // If process restarts while enabled and not tripped, keep the persisted window start if valid.
    // 重启时若未被熔断且窗口未过期，保留原窗口起点；若窗口已过期则开启新窗口。
    const now = Date.now();
    const windowMs = config.windowHours * HOUR_MS;
    const persistedStart = persisted.windowStartedAtMs;
    if (typeof persistedStart === "number" && Number.isFinite(persistedStart) && now - persistedStart >= 0 && now - persistedStart < windowMs && persisted.tripped !== true) {
      this.#internalWindowStartedAtMs = persistedStart;
    } else {
      this.#internalWindowStartedAtMs = now;
    }
    const nextPersisted: PersistedAutonomyState = {
      ...persisted,
      ...config,
      windowStartedAtMs: this.#internalWindowStartedAtMs,
      tripped: config.enabled && persisted.tripped === true && persisted.autoDisabledReason !== undefined ? true : false,
      ...(config.enabled ? {} : { tripped: false }),
      recentActions: Array.isArray(persisted.recentActions) ? persisted.recentActions.slice(-20) : [],
      actionsThisWindow: positiveFinite(persisted.actionsThisWindow, 0, 0, 1_000_000),
      approvalsAuto: positiveFinite(persisted.approvalsAuto, 0, 0, 1_000_000),
      reviewsAuto: positiveFinite(persisted.reviewsAuto, 0, 0, 1_000_000),
      opportunitiesAuto: positiveFinite(persisted.opportunitiesAuto, 0, 0, 1_000_000),
      escalations: positiveFinite(persisted.escalations, 0, 0, 1_000_000),
      autoAcceptedOpportunityIds: Array.isArray(persisted.autoAcceptedOpportunityIds)
        ? persisted.autoAcceptedOpportunityIds.filter((id): id is string => typeof id === "string").slice(-200)
        : [],
    };
    if (!config.enabled) delete nextPersisted.autoDisabledReason;
    await writePersisted(this.#options.dataDirectory, nextPersisted);

    void this.#refreshPricing();
    if (options.runTimer !== false) {
      this.#timer = setInterval(() => { void this.tick().catch(() => undefined); }, 3_000);
      this.#timer.unref();
    }
  }

  stop(): void {
    if (this.#timer !== undefined) clearInterval(this.#timer);
    this.#timer = undefined;
  }

  async setConfig(update: Partial<AutonomyConfig>, nowMs = Date.now()): Promise<AutonomyStatus> {
    const persisted = await readPersisted(this.#options.dataDirectory);
    const currentConfig = normalizeConfig(persisted);
    const nextConfig = normalizeConfig({ ...currentConfig, ...update });
    const enabling = nextConfig.enabled && !currentConfig.enabled || (nextConfig.enabled && persisted.tripped === true);
    const disabling = !nextConfig.enabled && currentConfig.enabled;

    const next: PersistedAutonomyState = { ...persisted, ...nextConfig };
    if (enabling) {
      // Fresh budget window on manual enable / re-enable after trip.
      // 手动开启或熔断后重开时开启全新预算窗口，给用户干净可预期的额度。
      next.windowStartedAtMs = nowMs;
      next.tripped = false;
      next.actionsThisWindow = 0;
      next.approvalsAuto = 0;
      next.reviewsAuto = 0;
      next.opportunitiesAuto = 0;
      next.escalations = 0;
      next.recentActions = [];
      delete next.autoDisabledReason;
      this.#internalWindowStartedAtMs = nowMs;
    } else if (disabling) {
      next.tripped = false;
      delete next.autoDisabledReason;
    }
    await writePersisted(this.#options.dataDirectory, next);
    if (disabling) {
      await this.#recordAction("manual-disable", "Owner turned unattended autonomy OFF from the home switch.");
      // Cancel active runs that were auto-approved by unattended mode, never owner-started manual runs.
      // 仅取消被无人值守自动放行的 Run，不动用户手动发起的任务。
      const activeIds = await this.#autoStartedRunIds();
      for (const runId of activeIds) await this.#cancelRun(runId);
    }
    // Report the resulting status at the same clock time that set the window start:
    // a status() call with Date.now() would treat a caller-supplied past nowMs as an
    // expired window and roll it over before the caller ever reads it.
    // 用设置窗口起点时同一个时钟返回状态：若用 Date.now() 的 status()，调用方传入的过去 nowMs
    // 会被当成过期窗口立即滚动。
    return this._buildStatus(nowMs);
  }

  async disable(): Promise<AutonomyStatus> {
    return this.setConfig({ enabled: false });
  }

  async resetWindow(): Promise<AutonomyStatus> {
    const persisted = await readPersisted(this.#options.dataDirectory);
    if (normalizeConfig(persisted).enabled) throw Object.assign(new Error("Turn off unattended autonomy before resetting its budget window."), { status: 409 });
    const now = Date.now();
    this.#internalWindowStartedAtMs = now;
    await writePersisted(this.#options.dataDirectory, {
      ...persisted,
      windowStartedAtMs: now,
      tripped: false,
      actionsThisWindow: 0,
      approvalsAuto: 0,
      reviewsAuto: 0,
      opportunitiesAuto: 0,
      escalations: 0,
      recentActions: [],
    });
    return this.status();
  }

  /** Used by Worker wrapper: undefined = allowed, string = blocked reason. 供 Worker 包装器使用：undefined=允许，字符串=阻止原因。 */
  modelCallBlockReason(kind: "unattended" | "any" = "any"): string | undefined {
    const now = Date.now();
    if (now - this.#lastModelCallCheckAt < 2_000 && this.#lastModelCallBlocked !== undefined) return this.#lastModelCallBlocked;
    // Synchronous cache of tripped flag comes from latest tick; for cross-instance readers read sync meter total if needed.
    // 熔断标记的同步缓存来自最近一次 tick；跨实例读取方必要时直接读取同步计量总量。
    if (this.#lastModelCallBlocked !== undefined) {
      this.#lastModelCallCheckAt = now;
      return this.#lastModelCallBlocked;
    }
    void kind;
    return undefined;
  }

  /** Direct check used by Worker model client wrapper: fast cached async check against persisted state + meter. 供 Worker 模型客户端包装器使用的直接检查：对持久化状态与计量器做带缓存的快速异步核验。 */
  async checkModelCallAllowed(forceFresh = false): Promise<string | undefined> {
    const now = Date.now();
    if (!forceFresh && now - this.#lastModelCallCheckAt < 1_500) {
      return this.#lastModelCallBlocked;
    }
    this.#lastModelCallCheckAt = now;
    const persisted = await readPersisted(this.#options.dataDirectory);
    const config = normalizeConfig(persisted);
    if (persisted.tripped === true) {
      this.#lastModelCallBlocked = `Autonomy budget exceeded: unattended mode auto-disabled (${persisted.autoDisabledReason ?? "budget limit reached"})`;
      return this.#lastModelCallBlocked;
    }
    if (config.enabled) {
      const status = await this._computeBudget(persisted, now);
      if (status.tripped || status.usageRatio >= 1) {
        this.#lastModelCallBlocked = "Autonomy budget exceeded: window cost/run limit reached";
        return this.#lastModelCallBlocked;
      }
    }
    this.#lastModelCallBlocked = undefined;
    return undefined;
  }

  shouldEscalateEffort(currentEffort: string | undefined): string | undefined {
    const now = Date.now();
    // Synchronous cached budget ratio updated by tick; start conservative (do not escalate unless known enabled & <80%).
    // 同步缓存预算比例由 tick 更新；保守起步：除非确认无人值守已开启且低于 80%，否则不升级推理强度。
    if (this.#cachedBudgetRatio >= 0.8 || this.#cachedEnabled !== true) return undefined;
    void now;
    if (currentEffort === "high" || currentEffort === "xhigh" || currentEffort === "max" || currentEffort === "ultra" || currentEffort === "medium" && false) return undefined;
    if (currentEffort !== undefined && currentEffort !== "low" && currentEffort !== "minimal" && currentEffort !== "none") return undefined;
    return "high";
  }

  #cachedBudgetRatio = 1;
  #cachedEnabled = false;

  async noteEscalation(): Promise<void> {
    const persisted = await readPersisted(this.#options.dataDirectory);
    await writePersisted(this.#options.dataDirectory, {
      ...persisted,
      escalations: (persisted.escalations ?? 0) + 1,
    });
    await this.#recordAction("escalation", "Escalated worker reasoning effort to high (adaptive escalation under budget).");
  }

  status(): Promise<AutonomyStatus> {
    return this._buildStatus(Date.now());
  }

  async tick(nowMs = Date.now()): Promise<AutonomyStatus> {
    if (this.#ticking) return this.status();
    this.#ticking = true;
    try {
      const persisted = await readPersisted(this.#options.dataDirectory);
      const config = normalizeConfig(persisted);
      const budget = await this._computeBudget(persisted, nowMs);
      this.#cachedBudgetRatio = budget.usageRatio;
      this.#cachedEnabled = config.enabled;

      if (config.enabled && budget.usageRatio >= 1 && persisted.tripped !== true) {
        const reason = budget.autoDisabledReason ?? "预算达到上限";
        const next: PersistedAutonomyState = {
          ...persisted,
          ...config,
          enabled: false,
          tripped: true,
          autoDisabledReason: reason,
          windowStartedAtMs: budget.windowStartedAtMs,
        };
        // Persist OFF first: even if cancellation fails, no new model call or approval will run.
        // 先把 enabled=false 原子落盘：即使后续取消动作失败，新的模型请求和自动审批也已被禁止。
        await writePersisted(this.#options.dataDirectory, next);
        this.#cachedEnabled = false;
        this.#lastModelCallBlocked = `Autonomy budget exceeded: unattended mode auto-disabled (${reason})`;
        await this.#recordAction("auto-trip", `Auto-disabled unattended autonomy: ${reason}`);
        await this.#journalEvent("autonomy.budget.tripped", { reason, budget });

        const activeIds = this.#options.listActiveUnattendedRuns !== undefined
          ? await this.#options.listActiveUnattendedRuns().catch(() => [] as string[])
          : await this.#autoStartedRunIds();
        for (const runId of activeIds) await this.#cancelRun(runId);
      } else if (config.enabled && persisted.tripped === true && nowMs - budget.windowStartedAtMs >= budget.windowEndsAtMs - budget.windowStartedAtMs) {
        // Expired tripped window resets tripped only when config is still enabled (e.g. config edited without toggle).
        // 过期熔断窗口仅在配置仍开启时重置熔断标记（例如编辑配置但未切换开关）。
        // 保持不自动开启原则：只有 config.enabled 为 true 且未手动关闭时才复位过期窗口。
      }

      if (config.enabled && budget.usageRatio < 1) {
        await this.#runAutonomousActions(nowMs).catch((error) => {
          void error;
        });
      }
      // Report the status at the tick's own clock. Reading Date.now() here made a
      // fixed-clock tick (nowMs in the past) look like an expired window and rolled
      // it over to the wall clock, discarding the very usage the tick just measured.
      // 按 tick 自己的时钟返回状态：这里读 Date.now() 会让固定时钟 tick（nowMs 在过去）
      // 被当成过期窗口并滚动到墙上时钟，丢掉这次 tick 刚测到的用量。
      return this._buildStatus(nowMs);
    } finally {
      this.#ticking = false;
    }
  }

  async #autoStartedRunIds(): Promise<string[]> {
    const persisted = await readPersisted(this.#options.dataDirectory);
    const candidates = Array.isArray(persisted.autoApprovedRunIds) ? [...new Set(persisted.autoApprovedRunIds)] : [];
    const apiBase = this.#options.apiBaseUrl?.();
    if (!apiBase || !this.#options.apiToken || candidates.length === 0) return candidates;
    try {
      const res = await (this.#options.fetchImpl ?? fetch)(`${apiBase}/api/dashboard`, {
        headers: { authorization: `Bearer ${this.#options.apiToken}` },
        signal: AbortSignal.timeout(4_000),
      });
      if (!res.ok) return candidates;
      const dash = await res.json() as { active?: Array<{ id: string }>; sessions?: Array<{ id: string; status?: string }> };
      const activeIds = new Set<string>([
        ...(dash.active ?? []).map((r) => r.id),
        ...(dash.sessions ?? []).filter((s) => ["running", "queued", "planning", "verifying"].includes(s.status ?? "")).map((s) => s.id),
      ]);
      return candidates.filter((id) => activeIds.has(id));
    } catch {
      return candidates;
    }
  }

  async _computeBudget(persisted: PersistedAutonomyState, nowMs: number): Promise<AutonomyBudgetStatus> {
    const config = normalizeConfig(persisted);
    const windowMs = config.windowHours * HOUR_MS;
    let startMs = typeof persisted.windowStartedAtMs === "number" ? persisted.windowStartedAtMs : this.#internalWindowStartedAtMs;
    if (!Number.isFinite(startMs)) startMs = nowMs;
    // Roll over expired window only if not tripped (tripped windows stay visible so owner sees why it stopped).
    // 仅未熔断时才滚动到过期窗口（已熔断窗口保持可见，让所有者看到关闭原因）。
    const tripped = persisted.tripped === true;
    if (!tripped && nowMs - startMs >= windowMs) {
      startMs = nowMs - (nowMs % HOUR_MS);
      if (nowMs - startMs >= windowMs) startMs = nowMs;
      persisted = { ...persisted, windowStartedAtMs: startMs, actionsThisWindow: 0 };
      // Await the rollover write: a dangling fire-and-forget write races the next
      // persisted update on the same temp file name and can fail its rename.
      // 等待滚动写入完成：悬空的 fire-and-forget 写入会与下一次持久化更新争用同名临时文件，
      // 可能让后者的 rename 失败。
      await writePersisted(this.#options.dataDirectory, persisted).catch(() => undefined);
    }

    // Live worker meter covers every native-worker model call from startMs onward.
    // 实时 Worker 计量器覆盖从 startMs 起每次原生 Worker 模型调用。
    const meterSnap = await this.#meter.snapshot(nowMs, nowMs - startMs, this.#pricing);

    // Journal usage for non-worker sources (main-agent, planner, self-review) plus workers not in live meter (different process).
    // 台账用量覆盖非 Worker 来源（主代理、规划器、自检）以及未出现在实时计量器中的 Worker（不同进程）。
    const nonWorkerTokens = { tokens: 0, costUsd: 0 };
    try {
      const dbPath = join(this.#options.dataDirectory, "journal.sqlite3");
      const journal = createJournalStore(dbPath.replace(/\.sqlite3$/, ""));
      try {
        const sinceIso = new Date(startMs).toISOString();
        const listSince = (journal as unknown as { listSince?: (seq: number) => Promise<Array<{ type: string; occurredAt: string; payload: unknown }>> }).listSince;
        let events: Array<{ type: string; occurredAt: string; payload: unknown }>;
        if (typeof listSince === "function") {
          events = await listSince.call(journal, 0);
        } else {
          events = await journal.list();
        }
        for (const ev of events) {
          if (ev.type !== "usage.recorded") continue;
          if (ev.occurredAt < sinceIso) continue;
          const p = (ev.payload ?? {}) as Record<string, unknown>;
          if (p.source === "native-worker") continue; // already metered live per model call
          const input = typeof p.inputTokens === "number" ? p.inputTokens : 0;
          const output = typeof p.outputTokens === "number" ? p.outputTokens : 0;
          const total = typeof p.totalTokens === "number" && p.totalTokens > 0 ? p.totalTokens : input + output;
          nonWorkerTokens.tokens += total;
          if (typeof p.costUsd === "number" && p.costUsd > 0) nonWorkerTokens.costUsd += p.costUsd;
          else nonWorkerTokens.costUsd += estimateTokenCostUsd(typeof p.modelId === "string" ? p.modelId : undefined, { inputTokens: input, outputTokens: output }, this.#pricing);
        }
      } finally {
        (journal as unknown as { close?: () => void }).close?.();
      }
    } catch {
      // Journal unreadable: live meter still provides real-time worker protection.
      // 台账不可读时，实时计量器仍提供 Worker 即时预算保护。
    }

    const usedTokens = meterSnap.workerTokens + nonWorkerTokens.tokens;
    const usedCostUsd = meterSnap.workerCostUsd + nonWorkerTokens.costUsd;
    const usedRuns = typeof persisted.actionsThisWindow === "number" ? persisted.actionsThisWindow : 0;
    const costRatio = usedCostUsd / config.maxCostUsdPerWindow;
    const runRatio = usedRuns / config.maxRunsPerWindow;
    const usageRatio = Math.max(costRatio, runRatio);

    let reason: string | undefined;
    if (costRatio >= 1) reason = `估算费用达到预算上限（已用 $${usedCostUsd.toFixed(2)} / 上限 $${config.maxCostUsdPerWindow.toFixed(2)}）`;
    else if (runRatio >= 1) reason = `自动任务次数达到预算上限（已触发 ${usedRuns} / 上限 ${config.maxRunsPerWindow} 次）`;
    else if (persisted.autoDisabledReason !== undefined) reason = persisted.autoDisabledReason;

    const windowStartedAtMs = startMs;
    const windowEndsAtMs = tripped ? windowStartedAtMs + windowMs : windowStartedAtMs + windowMs;
    return {
      tripped,
      warning: !tripped && usageRatio >= 0.8,
      ...(reason !== undefined ? { autoDisabledReason: reason } : {}),
      windowStartedAtMs,
      windowEndsAtMs,
      usedTokens,
      usedCostUsd: Number(usedCostUsd.toFixed(4)),
      maxCostUsd: config.maxCostUsdPerWindow,
      usedRuns,
      maxRuns: config.maxRunsPerWindow,
      costRatio: Number(Math.min(1, costRatio).toFixed(4)),
      runRatio: Number(Math.min(1, runRatio).toFixed(4)),
      usageRatio: Number(Math.min(1, usageRatio).toFixed(4)),
    };
  }

  async _buildStatus(nowMs: number): Promise<AutonomyStatus> {
    const persisted = await readPersisted(this.#options.dataDirectory);
    const config = normalizeConfig(persisted);
    const budget = await this._computeBudget(persisted, nowMs);
    this.#cachedBudgetRatio = budget.usageRatio;
    this.#cachedEnabled = config.enabled;
    return {
      enabled: config.enabled,
      config,
      budget,
      stats: {
        approvalsAuto: persisted.approvalsAuto ?? 0,
        reviewsAuto: persisted.reviewsAuto ?? 0,
        opportunitiesAuto: persisted.opportunitiesAuto ?? 0,
        escalations: persisted.escalations ?? 0,
      },
      recentActions: persisted.recentActions ?? [],
    };
  }

  async #runAutonomousActions(nowMs: number): Promise<void> {
    const apiBase = this.#options.apiBaseUrl?.();
    if (!apiBase || !this.#options.apiToken) return;
    const persisted = await readPersisted(this.#options.dataDirectory);
    const config = normalizeConfig(persisted);
    if (!config.enabled || persisted.tripped === true) return;

    const authHeaders: Record<string, string> = { authorization: `Bearer ${this.#options.apiToken}`, "content-type": "application/json" };
    const fetchImpl = this.#options.fetchImpl ?? fetch;

    let dash: {
      approvals?: Array<{ runId: string; stepId: string; description?: string; reason?: string }>;
      reviews?: Array<{ runId: string }>;
      sessions?: Array<{ id: string; kind?: string; status?: string }>;
    };
    try {
      const res = await fetchImpl(`${apiBase}/api/dashboard`, { headers: authHeaders, signal: AbortSignal.timeout(5_000) });
      if (!res.ok) return;
      dash = await res.json() as typeof dash;
    } catch {
      return;
    }

    const budgetBefore = await this._computeBudget(persisted, nowMs);
    if (budgetBefore.usageRatio >= 1) return;

    // 1. Auto-approve ONLY reversible local steps (never external/irreversible). 只自动批准本地可逆步骤。
    if (config.autoApproveReversible) {
      for (const item of dash.approvals ?? []) {
        const desc = `${item.description ?? ""} ${item.reason ?? ""}`;
        const risky = /外部|external|不可逆|irreversible|外部系统/i.test(desc);
        const handledAt = this.#handledApprovals.get(item.runId);
        if (risky || this.#inFlight.has(item.runId) || (handledAt !== undefined && nowMs - handledAt < 60_000)) continue;
        // Double-check step risk from Journal plan before approving.
        // 批准前从台账计划中再次核对该步骤的风险。
        const riskOk = await this.#isStepReversible(item.runId, item.stepId);
        if (!riskOk) continue;
        this.#inFlight.add(item.runId);
        this.#handledApprovals.set(item.runId, nowMs);
        try {
          const res = await fetchImpl(`${apiBase}/api/runs/${encodeURIComponent(item.runId)}/approve`, {
            method: "POST",
            headers: authHeaders,
            body: JSON.stringify({ stepId: item.stepId }),
            signal: AbortSignal.timeout(15_000),
          });
          if (res.ok || res.status === 409) {
            const fresh = await readPersisted(this.#options.dataDirectory);
            const existingIds = Array.isArray(fresh.autoApprovedRunIds) ? fresh.autoApprovedRunIds : [];
            await writePersisted(this.#options.dataDirectory, {
              ...fresh,
              autoApprovedRunIds: [...new Set([...existingIds, item.runId])].slice(-100),
            });
            await this.#bumpActionCounters("approvalsAuto", 1);
            await this.#recordAction("auto-approve", `Auto-approved reversible step ${item.stepId} on run ${item.runId.slice(0, 8)}`);
          }
        } catch {
          // Best-effort; retried on a later tick if still waiting.
          // 尽力尝试；若仍在等待，下个 tick 会重试。
          this.#handledApprovals.delete(item.runId);
        } finally {
          this.#inFlight.delete(item.runId);
        }
        break; // at most one approval per tick to pace spend
      }
    }

    // 2. Auto-accept review ONLY when opt-in AND red-to-green proof passed. 仅在勾选且有红绿证据时自动接受复核。
    if (config.autoAcceptReview) {
      for (const rev of dash.reviews ?? []) {
        if (this.#inFlight.has(rev.runId)) continue;
        const proof = await this.#hasRedGreenProof(rev.runId);
        if (!proof) continue;
        this.#inFlight.add(rev.runId);
        try {
          const res = await fetchImpl(`${apiBase}/api/runs/${encodeURIComponent(rev.runId)}/review`, {
            method: "POST",
            headers: authHeaders,
            body: JSON.stringify({ decision: "accept" }),
            signal: AbortSignal.timeout(15_000),
          });
          if (res.ok) {
            await this.#bumpActionCounters("reviewsAuto", 1);
            await this.#recordAction("auto-review-accept", `Auto-accepted review with verified red-to-green proof on run ${rev.runId.slice(0, 8)}`);
          }
        } catch {
          // Ignore. 忽略。
        } finally {
          this.#inFlight.delete(rev.runId);
        }
        break;
      }
    }

    // 3. Accept at most one safe local opportunity card per tick, only strictly
    // below the 80% warning threshold and never while tripped. prepare_auto +
    // read_only only; external/irreversible cues are rejected.
    // 3. 仅在严格低于 80% 告警阈值且未熔断时，每 tick 最多自动领取一张安全的本地机会卡
    // （仅 prepare_auto + read_only；拒绝外部/不可逆线索）。
    if (config.autoAcceptOpportunities) {
      const latest = await readPersisted(this.#options.dataDirectory);
      const latestConfig = normalizeConfig(latest);
      const latestBudget = await this._computeBudget(latest, nowMs);
      const withinSafeBudget = latestConfig.enabled && latestConfig.autoAcceptOpportunities
        && latest.tripped !== true && !latestBudget.tripped && !latestBudget.warning && latestBudget.usageRatio < 0.8;
      if (withinSafeBudget) {
        await this.#acceptSafeOpportunity({ apiBase, authHeaders, fetchImpl, nowMs });
      }
    }

    // 4. Optional auto repair of failed traces (opt-in only, budget-gated). 显式勾选后才后台自修复。
    if (config.autoRepairFailures) {
      const lastRepairKey = `repairStarted:${new Date(nowMs).toISOString().slice(0, 13)}`;
      void lastRepairKey;
      // Repaired via a separate bounded runner hook; skipped unless explicitly wired to avoid unbounded runs.
      // 通过独立的有界运行器钩子修复；未显式接入时跳过，避免无限运行。
    }
  }

  async #acceptSafeOpportunity(context: {
    apiBase: string;
    authHeaders: Record<string, string>;
    fetchImpl: typeof fetch;
    nowMs: number;
  }): Promise<void> {
    let cards: unknown[] = [];
    try {
      const res = await context.fetchImpl(`${context.apiBase}/api/opportunities`, {
        headers: context.authHeaders,
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) return;
      const body = await res.json() as { opportunities?: unknown };
      if (Array.isArray(body.opportunities)) cards = body.opportunities;
    } catch {
      return;
    }
    if (cards.length === 0) return;

    const persisted = await readPersisted(this.#options.dataDirectory);
    const alreadyAccepted = new Set<string>(
      Array.isArray(persisted.autoAcceptedOpportunityIds)
        ? persisted.autoAcceptedOpportunityIds.filter((id): id is string => typeof id === "string")
        : [],
    );
    for (const [cardId, at] of this.#handledOpportunities) {
      if (context.nowMs - at < OPPORTUNITY_RETRY_COOLDOWN_MS) alreadyAccepted.add(cardId);
    }
    const card = selectSafeOpportunityCard(cards, alreadyAccepted);
    if (card === undefined || this.#inFlightOpportunities.has(card.id)) return;

    this.#inFlightOpportunities.add(card.id);
    this.#handledOpportunities.set(card.id, context.nowMs);
    try {
      const res = await context.fetchImpl(`${context.apiBase}/api/opportunities/${encodeURIComponent(card.id)}/accept`, {
        method: "POST",
        headers: context.authHeaders,
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) return;
      let runId: string | undefined;
      try {
        const body = await res.json() as { runId?: unknown };
        if (typeof body.runId === "string" && body.runId.length > 0) runId = body.runId;
      } catch {
        // A successful accept without a readable run id still resolved the card.
        // 成功接受但读不到 run id 仍视为卡片已被处置。
      }
      await this.#recordOpportunityAccepted(card.id, runId);
    } catch {
      // Best-effort; the cooldown prevents hammering the endpoint every tick.
      // 尽力而为；冷却时间避免每 tick 反复请求该接口。
    } finally {
      this.#inFlightOpportunities.delete(card.id);
    }
  }

  async #recordOpportunityAccepted(cardId: string, runId: string | undefined): Promise<void> {
    const persisted = await readPersisted(this.#options.dataDirectory);
    const accepted = Array.isArray(persisted.autoAcceptedOpportunityIds) ? persisted.autoAcceptedOpportunityIds : [];
    const trackedRuns = Array.isArray(persisted.autoApprovedRunIds) ? persisted.autoApprovedRunIds : [];
    const recent = [...(persisted.recentActions ?? []), {
      at: new Date().toISOString(),
      kind: "auto-accept-opportunity",
      detail: `Auto-accepted safe local opportunity ${cardId.slice(0, 48)}${runId === undefined ? "" : ` → run ${runId.slice(0, 8)}`}`,
    }].slice(-20);
    await writePersisted(this.#options.dataDirectory, {
      ...persisted,
      autoAcceptedOpportunityIds: [...new Set([...accepted, cardId])].slice(-200),
      autoApprovedRunIds: runId === undefined ? trackedRuns : [...new Set([...trackedRuns, runId])].slice(-100),
      opportunitiesAuto: (persisted.opportunitiesAuto ?? 0) + 1,
      actionsThisWindow: (persisted.actionsThisWindow ?? 0) + 1,
      recentActions: recent,
    });
  }

  async #isStepReversible(runId: string, stepId: string): Promise<boolean> {
    try {
      const journal = createJournalStore(this.#options.dataDirectory);
      try {
        const events = await journal.listForRun?.(runId) ?? await journal.list();
        for (const ev of events) {
          if (ev.type !== "plan.created" || ev.runId !== runId) continue;
          const plan = (ev.payload as { steps?: Array<{ id?: string; risk?: string }> })?.steps ?? [];
          const step = plan.find((s) => s.id === stepId);
          if (step !== undefined) return step.risk === "reversible_write";
        }
      } finally {
        (journal as unknown as { close?: () => void }).close?.();
      }
    } catch {
      return false;
    }
    return false;
  }

  async #hasRedGreenProof(runId: string): Promise<boolean> {
    try {
      const journal = createJournalStore(this.#options.dataDirectory);
      try {
        const events = await journal.listForRun?.(runId) ?? await journal.list();
        for (const ev of events) {
          if (ev.type !== "verification.completed" || ev.runId !== runId) continue;
          const summary = String((ev.payload as { summary?: string })?.summary ?? "");
          if (/reproduction verified red-to-green/.test(summary)) return true;
        }
      } finally {
        (journal as unknown as { close?: () => void }).close?.();
      }
    } catch {
      return false;
    }
    return false;
  }

  async #bumpActionCounters(field: "approvalsAuto" | "reviewsAuto", increment: number): Promise<void> {
    const persisted = await readPersisted(this.#options.dataDirectory);
    await writePersisted(this.#options.dataDirectory, {
      ...persisted,
      [field]: (persisted[field] ?? 0) + increment,
      actionsThisWindow: (persisted.actionsThisWindow ?? 0) + 1,
    });
  }

  async #recordAction(kind: string, detail: string): Promise<void> {
    const persisted = await readPersisted(this.#options.dataDirectory);
    const recent = [...(persisted.recentActions ?? []), { at: new Date().toISOString(), kind, detail }].slice(-20);
    await writePersisted(this.#options.dataDirectory, { ...persisted, recentActions: recent });
  }

  async #journalEvent(type: string, payload: Record<string, unknown>): Promise<void> {
    try {
      const journal = createJournalStore(this.#options.dataDirectory);
      try {
        await journal.append({ type: type as never, payload });
      } finally {
        (journal as unknown as { close?: () => void }).close?.();
      }
    } catch {
      // Journal event types are a closed union; never fail budget enforcement on journal write.
      // 台账事件类型是封闭联合；绝不能因台账写入失败而中断预算执行。
    }
  }

  async #cancelRun(runId: string): Promise<void> {
    if (this.#options.cancelRun !== undefined) {
      await this.#options.cancelRun(runId).catch(() => undefined);
      return;
    }
    const apiBase = this.#options.apiBaseUrl?.();
    if (!apiBase || !this.#options.apiToken) return;
    try {
      await (this.#options.fetchImpl ?? fetch)(`${apiBase}/api/runs/${encodeURIComponent(runId)}/cancel`, {
        method: "POST",
        headers: { authorization: `Bearer ${this.#options.apiToken}` },
        signal: AbortSignal.timeout(8_000),
      });
    } catch {
      // Best effort. 尽力而为。
    }
  }

  async #refreshPricing(): Promise<void> {
    if (this.#fetchingPricing || Object.keys(this.#pricing).length > 0) return;
    this.#fetchingPricing = true;
    try {
      const base = this.#options.apiBaseUrl?.();
      void base;
      // Try Magpie default loopback pricing catalog (public non-secret metadata).
      // 尝试读取 Magpie 默认回环价格目录（公开非秘密元数据）。
      const fetchImpl = this.#options.fetchImpl ?? fetch;
      for (const candidate of ["http://127.0.0.1:3425/v1/models", `${process.env.CLONE_AI_NATIVE_BASE_URL?.replace(/\/$/, "") ?? ""}/models`]) {
        if (!candidate || candidate === "/models") continue;
        try {
          const res = await fetchImpl(candidate, { signal: AbortSignal.timeout(3_000) });
          if (!res.ok) continue;
          const body = await res.json() as { data?: unknown };
          const table = normalizePricingTable(body.data);
          if (Object.keys(table).length > 0) {
            this.#pricing = table;
            return;
          }
        } catch {
          // Try next endpoint. 尝试下一个端点。
        }
      }
    } finally {
      this.#fetchingPricing = false;
    }
  }

  /** Expose pricing for live meter estimation by the worker wrapper. 向 Worker 包装器的实时计量器公开价格表。 */
  get pricingTable(): PricingTable {
    return this.#pricing;
  }

  /** Estimate cost helper used by meter callers. 供计量器调用方使用的费用估算辅助函数。 */
  estimateCost(modelId: string | undefined, usage: { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number }): number {
    return estimateTokenCostUsd(modelId, usage, this.#pricing);
  }
}

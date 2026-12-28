/**
 * Opt-in unattended autonomy controller.
 *
 * There are no budget ceilings in this controller: nothing turns autonomy off
 * or blocks a worker model call because of token usage, cost or action counts.
 * The only automatic stops left in the product are context auto-compaction and
 * the single-tool repeat guard in the shared agent loop.
 * 可选开启的无人值守自治控制器。
 *
 * 本控制器不设任何预算上限：不会因 token 用量、费用或动作次数关闭自治或拦截 Worker
 * 模型调用。产品中唯一保留的自动停止是上下文自动压缩与共享循环里的单工具重复调用守卫。
 */
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import { readJsonFile, writeJsonAtomic } from "../config/json-file.ts";
import { createJournalStore } from "../core/sqlite-journal.ts";
import type { OpportunityCard } from "../opportunity/opportunity.ts";

const CONFIG_FILE = "autonomy.json";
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
  /** Accept safe local (prepare_auto + read_only) opportunity cards. 自动领取安全的本地只读机会卡。 */
  autoAcceptOpportunities: boolean;
  /** Background self-repair lane runs on failed traces. Default OFF (token heavy). 后台自动自修复（默认关闭，极耗 Token）。 */
  autoRepairFailures: boolean;
  /** Allow escalating worker reasoning effort to high when stuck. 卡壳时自动提升推理强度。 */
  adaptiveEscalation: boolean;
}

export const DEFAULT_AUTONOMY_CONFIG: AutonomyConfig = {
  enabled: false,
  autoApproveReversible: true,
  autoAcceptReview: false,
  autoAcceptOpportunities: true,
  autoRepairFailures: false,
  adaptiveEscalation: true,
};

export interface AutonomyStatus {
  enabled: boolean;
  config: AutonomyConfig;
  stats: { approvalsAuto: number; reviewsAuto: number; opportunitiesAuto: number; escalations: number };
  recentActions: Array<{ at: string; kind: string; detail: string }>;
}

interface PersistedAutonomyState extends Partial<AutonomyConfig> {
  approvalsAuto?: number;
  reviewsAuto?: number;
  opportunitiesAuto?: number;
  escalations?: number;
  recentActions?: Array<{ at: string; kind: string; detail: string }>;
  autoApprovedRunIds?: string[];
  autoAcceptedOpportunityIds?: string[];
}

// Fields written by the removed budget circuit breaker; dropped on the next write.
// 已移除的预算断路器写下的字段；下一次写入时丢弃。
const LEGACY_BUDGET_FIELDS = [
  "maxTokensPerWindow",
  "windowHours",
  "maxCostUsdPerWindow",
  "maxRunsPerWindow",
  "windowStartedAtMs",
  "tripped",
  "autoDisabledReason",
  "actionsThisWindow",
] as const;

function counterValue(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.min(1_000_000, Math.floor(value)) : 0;
}

function normalizeConfig(raw: Partial<PersistedAutonomyState> | undefined): AutonomyConfig {
  return {
    enabled: raw?.enabled === true,
    autoApproveReversible: raw?.autoApproveReversible !== false,
    autoAcceptReview: raw?.autoAcceptReview === true,
    autoAcceptOpportunities: raw?.autoAcceptOpportunities !== false,
    autoRepairFailures: raw?.autoRepairFailures === true,
    adaptiveEscalation: raw?.adaptiveEscalation !== false,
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
  const clean: PersistedAutonomyState = { ...next };
  for (const field of LEGACY_BUDGET_FIELDS) delete (clean as unknown as Record<string, unknown>)[field];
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
  fetchImpl?: typeof fetch;
}

export class AutonomyController {
  readonly #options: AutonomyControllerOptions;
  #timer: ReturnType<typeof setInterval> | undefined;
  #ticking = false;
  #inFlight = new Set<string>();
  #inFlightOpportunities = new Set<string>();
  #handledApprovals = new Map<string, number>();
  #handledOpportunities = new Map<string, number>();

  constructor(options: AutonomyControllerOptions) {
    this.#options = options;
  }

  async start(options: { runTimer?: boolean } = {}): Promise<void> {
    const persisted = await readPersisted(this.#options.dataDirectory);
    const config = normalizeConfig(persisted);
    const nextPersisted: PersistedAutonomyState = {
      ...persisted,
      ...config,
      recentActions: Array.isArray(persisted.recentActions) ? persisted.recentActions.slice(-20) : [],
      approvalsAuto: counterValue(persisted.approvalsAuto),
      reviewsAuto: counterValue(persisted.reviewsAuto),
      opportunitiesAuto: counterValue(persisted.opportunitiesAuto),
      escalations: counterValue(persisted.escalations),
      autoAcceptedOpportunityIds: Array.isArray(persisted.autoAcceptedOpportunityIds)
        ? persisted.autoAcceptedOpportunityIds.filter((id): id is string => typeof id === "string").slice(-200)
        : [],
    };
    await writePersisted(this.#options.dataDirectory, nextPersisted);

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
    const disabling = !nextConfig.enabled && currentConfig.enabled;

    const next: PersistedAutonomyState = { ...persisted, ...nextConfig };
    await writePersisted(this.#options.dataDirectory, next);
    if (disabling) {
      await this.#recordAction("manual-disable", "Owner turned unattended autonomy OFF from the home switch.");
      // Cancel active runs that were auto-approved by unattended mode, never owner-started manual runs.
      // 仅取消被无人值守自动放行的 Run，不动用户手动发起的任务。
      const activeIds = await this.#autoStartedRunIds();
      for (const runId of activeIds) await this.#cancelRun(runId);
    }
    // Report the resulting status at the caller's clock.
    // 按调用方的时钟返回状态。
    return this._buildStatus(nowMs);
  }

  async disable(): Promise<AutonomyStatus> {
    return this.setConfig({ enabled: false });
  }

  async noteEscalation(): Promise<void> {
    const persisted = await readPersisted(this.#options.dataDirectory);
    await writePersisted(this.#options.dataDirectory, {
      ...persisted,
      escalations: (persisted.escalations ?? 0) + 1,
    });
    await this.#recordAction("escalation", "Escalated worker reasoning effort to high (adaptive escalation).");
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
      if (config.enabled) {
        await this.#runAutonomousActions(nowMs).catch((error) => {
          void error;
        });
      }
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

  async _buildStatus(nowMs: number): Promise<AutonomyStatus> {
    void nowMs;
    const persisted = await readPersisted(this.#options.dataDirectory);
    const config = normalizeConfig(persisted);
    return {
      enabled: config.enabled,
      config,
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
    if (!config.enabled) return;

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
        break; // at most one approval per tick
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

    // 3. Accept at most one safe local opportunity card per tick. prepare_auto +
    // read_only only; external/irreversible cues are rejected.
    // 3. 每 tick 最多自动领取一张安全的本地机会卡（仅 prepare_auto + read_only；拒绝外部/不可逆线索）。
    if (config.autoAcceptOpportunities) {
      await this.#acceptSafeOpportunity({ apiBase, authHeaders, fetchImpl, nowMs });
    }

    // 4. Optional auto repair of failed traces (opt-in only). 显式勾选后才后台自修复。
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
    });
  }

  async #recordAction(kind: string, detail: string): Promise<void> {
    const persisted = await readPersisted(this.#options.dataDirectory);
    const recent = [...(persisted.recentActions ?? []), { at: new Date().toISOString(), kind, detail }].slice(-20);
    await writePersisted(this.#options.dataDirectory, { ...persisted, recentActions: recent });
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
}

/**
 * Pure bitemporal resolution over memory entries.
 *
 * Two clocks answer two different questions: `validFrom`/`createdAt` says when
 * a statement takes effect in the world, and `recordedAt` says when the system
 * learned it. Resolving at `(effectiveAt, knownAt)` therefore answers both
 * "what was in force on that day?" and "what did we know back then, or know
 * today about that day?" without mutating storage or touching the clock.
 *
 * 记忆的纯函数双时间解析。
 *
 * 两个时钟回答两个不同的问题：`validFrom`/`createdAt` 表示一条陈述在世界中何时生效，
 * `recordedAt` 表示系统何时获知它。按 `(effectiveAt, knownAt)` 解析因此能同时回答
 * "那一天什么安排有效？"以及"当时我们知道了什么、或今天回看那天知道了什么？"，全程不修改存储、
 * 不读取当前系统时间。
 */

export interface TemporalCandidateInput {
  id: string;
  status: string;
  createdAt: string;
  updatedAt?: string;
  recordedAt?: string;
  validFrom?: string;
  expiresAt?: string;
  supersededBy?: string;
  summary: string;
  type?: string;
  unresolved?: boolean;
}

/**
 * Extracts the calendar day (`YYYY-MM-DD`) from an ISO date or timestamp.
 * Non-date input returns its input string unchanged.
 * 从 ISO 日期或时间戳中提取日历日（`YYYY-MM-DD`）。非日期输入原样返回。
 */
export function dayOf(value: string): string {
  return value.length >= 10 ? value.slice(0, 10) : value;
}

/**
 * Start-of-day inclusive instant for effective-time comparisons: a bare
 * `YYYY-MM-DD` maps to 00:00:00.000 UTC so `validFrom` takes effect for the
 * whole calendar day.
 * 生效时间比较用的当日起点（含起点）：裸 `YYYY-MM-DD` 映射到 UTC 00:00:00.000，
 * 使 `validFrom` 对当天一整天生效。
 */
export function toEffectiveInstant(value: string): number {
  return value.length === 10 ? Date.parse(`${value}T00:00:00.000Z`) : Date.parse(value);
}

/**
 * End-of-day inclusive instant for knowledge-time comparisons: a bare
 * `YYYY-MM-DD` maps to 23:59:59.999 UTC so anything recorded during that day
 * counts as known on that day.
 * 获知时间比较用的当日终点（含终点）：裸 `YYYY-MM-DD` 映射到 UTC 23:59:59.999，
 * 使当天任何时刻记录的内容都算作当天已知。
 */
export function toKnownInstant(value: string): number {
  return value.length === 10 ? Date.parse(`${value}T23:59:59.999Z`) : Date.parse(value);
}

/**
 * Instant at which the system knew an entry; a date-only `recordedAt` uses the
 * inclusive end of that day. Falls back to `createdAt` for legacy rows without
 * `recordedAt`.
 * 系统获知某条记忆的瞬间；仅含日期的 `recordedAt` 按当天含尾时刻计算。旧数据缺少 `recordedAt` 时回退到 `createdAt`。
 */
function recordedInstant(entry: TemporalCandidateInput): number {
  return toKnownInstant(entry.recordedAt ?? entry.createdAt);
}

/**
 * Effective start instant of an entry: explicit `validFrom` keeps its exact
 * timestamp precision, while the `createdAt` fallback is compared at calendar
 * day granularity so a timestamped statement made today is in force when
 * querying with `effectiveAt = YYYY-MM-DD` for today.
 * 条目的生效起点瞬间：显式 `validFrom` 保留精确时间戳精度；回退到 `createdAt` 时按日历日粒度比较，
 * 使今天带时分秒写下的陈述在用 `effectiveAt = YYYY-MM-DD` 查询今天时同样算已生效。
 */
function effectiveInstantOf(entry: TemporalCandidateInput): number {
  return entry.validFrom !== undefined ? toEffectiveInstant(entry.validFrom) : toEffectiveInstant(dayOf(entry.createdAt));
}

/**
 * Resolves which formal memory is in force at `(effectiveAt, knownAt)`.
 *
 * Knowledge boundary is inclusive (`<=` end of `knownAt` day), effective start
 * is inclusive (`>=` start of `validFrom`), and expiry is exclusive
 * (`expiresAt` strictly after the effective instant). Archived entries are
 * admitted only as fallback predecessors — those carrying a `supersededBy` id
 * that still resolves in the input set — so manual or idle archives never come
 * back through the temporal chain. Unresolved items are returned separately
 * and can never win `value`.
 *
 * 解析在 `(effectiveAt, knownAt)` 生效的正式记忆。
 *
 * 获知边界含当天整天（`<=` `knownAt` 当天末尾），生效起点含当天起点（`>=` `validFrom` 当天起点），
 * 过期点不含（`expiresAt` 必须严格晚于生效瞬间）。已归档条目只作为被取代前驱进入回退候选——
 * 即带有能在输入集合中解析到的 `supersededBy` id——手动或闲置归档因此绝不会从时间链中复活。
 * 未决项单独返回，绝不会赢得 `value`。
 */
export function resolveTemporal<T extends TemporalCandidateInput>(
  entries: readonly T[],
  options: { effectiveAt: string; knownAt: string },
): { effectiveAt: string; knownAt: string; value?: T; chain: T[]; unresolved: T[] } {
  const effectiveAtMs = toEffectiveInstant(options.effectiveAt);
  const knownAtMs = toKnownInstant(options.knownAt);
  const knownIds = new Set(entries.map((entry) => entry.id));

  const unresolved = entries.filter((entry) => (
    entry.unresolved === true && recordedInstant(entry) <= knownAtMs
  ));
  const formal = entries.filter((entry) => {
    if (entry.unresolved === true) return false;
    if (recordedInstant(entry) > knownAtMs) return false;
    if (effectiveInstantOf(entry) > effectiveAtMs) return false;
    if (entry.expiresAt !== undefined && !(Date.parse(entry.expiresAt) > effectiveAtMs)) return false;
    if (entry.status === "active") return true;
    return entry.status === "archived" && entry.supersededBy !== undefined && knownIds.has(entry.supersededBy);
  });

  const chain = formal.sort((left, right) => {
    const effectiveDiff = effectiveInstantOf(right) - effectiveInstantOf(left);
    if (effectiveDiff !== 0) return effectiveDiff;
    const recordedDiff = recordedInstant(right) - recordedInstant(left);
    if (recordedDiff !== 0) return recordedDiff;
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  });
  return {
    effectiveAt: options.effectiveAt,
    knownAt: options.knownAt,
    ...(chain[0] === undefined ? {} : { value: chain[0] }),
    chain,
    unresolved,
  };
}

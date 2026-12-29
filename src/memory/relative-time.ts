/**
 * Deterministic relative-time resolver anchored on a memory's occurrence date.
 *
 * LLMs routinely miscount 7-day weekday offsets or weekend spans in their head;
 * this pure function computes exact calendar dates in UTC and returns short
 * annotations appended to recall lines without altering the quoted text.
 * 基于记忆发生日期的确定性相对时间解析器。
 *
 * 模型心算模 7 星期偏移与周末区间经常出错；本纯函数按 UTC 精确算出日历日期，
 * 以短注解形式附加在召回行上，绝不改动引用原话。
 */

const WEEKDAY_INDEX: Record<string, number> = {
  sunday: 0, sun: 0,
  monday: 1, mon: 1,
  tuesday: 2, tue: 2, tues: 2,
  wednesday: 3, wed: 3,
  thursday: 4, thu: 4, thur: 4, thurs: 4,
  friday: 5, fri: 5,
  saturday: 6, sat: 6,
};
const ZH_WEEKDAY: Record<string, number> = { "日": 0, "天": 0, "一": 1, "二": 2, "三": 3, "四": 4, "五": 5, "六": 6 };
const NUMBER_WORDS: Record<string, number> = {
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12,
};

export interface RelativeTimeResolution {
  phrase: string;
  resolved: string;
  kind: "day" | "range" | "month" | "year" | "week";
}

function utcDay(year: number, monthIndex: number, day: number): Date {
  return new Date(Date.UTC(year, monthIndex, day, 12, 0, 0));
}

function fmtDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function addDays(d: Date, n: number): Date {
  const out = new Date(d.getTime());
  out.setUTCDate(out.getUTCDate() + n);
  return out;
}

/**
 * Adds whole calendar months and clamps day-of-month to the destination month
 * length (e.g. Jan 31 + 1 month -> Feb 28 or Feb 29, never Mar 2/3).
 * 整月相加并把当月日数夹紧到目标月最大天数（如 1 月 31 日加一个月 -> 2 月 28/29 日，绝不溢到 3 月初）。
 */
export function addCalendarMonthsClamped(d: Date, months: number): Date {
  const totalMonths = d.getUTCFullYear() * 12 + d.getUTCMonth() + months;
  const y = Math.floor(totalMonths / 12);
  const m = ((totalMonths % 12) + 12) % 12;
  const lastDay = new Date(Date.UTC(y, m + 1, 0, 12)).getUTCDate();
  return utcDay(y, m, Math.min(d.getUTCDate(), lastDay));
}

function parseAnchor(anchorIso: string): Date | undefined {
  const m = String(anchorIso ?? "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m === null) return undefined;
  const d = utcDay(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isFinite(d.getTime()) ? d : undefined;
}

function toNumber(raw: string): number {
  const s = raw.trim().toLowerCase();
  if (/^\d+$/.test(s)) return Number(s);
  return NUMBER_WORDS[s] ?? 0;
}

/**
 * Resolves relative time phrases found in `text` relative to `anchorIso`
 * (`YYYY-MM-DD` or ISO timestamp). Returns up to `maxItems` unique annotations
 * in order of appearance, skipping nested matches like `yesterday` inside
 * `day before yesterday`.
 * 解析 `text` 中出现的相对时间短语（以 `anchorIso` 为基准），按出现顺序返回最多 `maxItems` 条去重注解，
 * 跳过嵌套重叠短语（例如 `day before yesterday` 内部不再重复算 `yesterday`）。
 */
export function resolveRelativeTimes(text: string, anchorIso: string | undefined, maxItems = 2): RelativeTimeResolution[] {
  const base = anchorIso === undefined ? undefined : parseAnchor(anchorIso);
  if (base === undefined) return [];
  const source = String(text ?? "");
  if (source.length === 0) return [];

  const hits: Array<{ pos: number; end: number; phrase: string; resolved: string; kind: RelativeTimeResolution["kind"] }> = [];
  const collect = (re: RegExp, map: (m: RegExpMatchArray) => { resolved: string; kind: RelativeTimeResolution["kind"] } | undefined): void => {
    for (const match of source.matchAll(re)) {
      const mapped = map(match);
      if (mapped !== undefined) {
        const pos = match.index ?? 0;
        hits.push({ pos, end: pos + match[0].length, phrase: match[0], ...mapped });
      }
    }
  };

  collect(/\b(?:the\s+)?day\s+before\s+yesterday\b/gi, () => ({ resolved: fmtDay(addDays(base, -2)), kind: "day" }));
  collect(/\b(?:the\s+)?day\s+after\s+tomorrow\b/gi, () => ({ resolved: fmtDay(addDays(base, 2)), kind: "day" }));
  collect(/\byesterday\b/gi, () => ({ resolved: fmtDay(addDays(base, -1)), kind: "day" }));
  collect(/\btomorrow\b/gi, () => ({ resolved: fmtDay(addDays(base, 1)), kind: "day" }));
  collect(/\btoday\b/gi, () => ({ resolved: fmtDay(base), kind: "day" }));
  collect(/\b(last|this past|next)\s+(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/gi, (m) => {
    const dir = m[1]!.toLowerCase() === "next" ? 1 : -1;
    const targetDow = WEEKDAY_INDEX[m[2]!.toLowerCase()]!;
    const curDow = base.getUTCDay();
    let delta: number;
    if (dir === -1) delta = curDow === targetDow ? -7 : -((curDow - targetDow + 7) % 7 || 7);
    else delta = curDow === targetDow ? 7 : ((targetDow - curDow + 7) % 7 || 7);
    return { resolved: fmtDay(addDays(base, delta)), kind: "day" };
  });
  collect(/\b(last|next)\s+weekend\b/gi, (m) => {
    const curDow = base.getUTCDay();
    let daysToNextSat = (6 - curDow + 7) % 7;
    if (curDow === 0) daysToNextSat = 6;
    if (m[1]!.toLowerCase() === "next") {
      const s = addDays(base, daysToNextSat);
      return { resolved: `${fmtDay(s)}..${fmtDay(addDays(s, 1))}`, kind: "range" };
    }
    const backToLastSun = curDow === 0 ? 7 : curDow;
    const lastSun = addDays(base, -backToLastSun);
    const lastSat = addDays(lastSun, -1);
    return { resolved: `${fmtDay(lastSat)}..${fmtDay(lastSun)}`, kind: "range" };
  });
  collect(/\b(\d+|a|an|one|two|three|four|five|six|seven|eight|nine|ten|twelve)\s+(days?|weeks?|months?)\s+ago\b/gi, (m) => {
    const n = toNumber(m[1]!);
    const unit = m[2]!.toLowerCase();
    const out = unit.startsWith("day") ? addDays(base, -n)
      : unit.startsWith("week") ? addDays(base, -7 * n)
      : addCalendarMonthsClamped(base, -n);
    return { resolved: fmtDay(out), kind: "day" };
  });
  collect(/\bin\s+(\d+|a|an|one|two|three|four|five|six|seven|eight|nine|ten|twelve)\s+(days?|weeks?|months?)\b/gi, (m) => {
    const n = toNumber(m[1]!);
    const unit = m[2]!.toLowerCase();
    const out = unit.startsWith("day") ? addDays(base, n)
      : unit.startsWith("week") ? addDays(base, 7 * n)
      : addCalendarMonthsClamped(base, n);
    return { resolved: fmtDay(out), kind: "day" };
  });
  collect(/\b(last|next)\s+month\b/gi, (m) => {
    const n = m[1]!.toLowerCase() === "next" ? 1 : -1;
    return { resolved: addCalendarMonthsClamped(base, n).toISOString().slice(0, 7), kind: "month" };
  });
  collect(/\b(next|last)\s+year\b/gi, (m) => ({ resolved: String(base.getUTCFullYear() + (m[1]!.toLowerCase() === "next" ? 1 : -1)), kind: "year" }));

  // Chinese relative expressions 中文相对时间表达
  collect(/大前天|大后天|前天|昨天|昨日|今天|今日|明天|后天/g, (m) => {
    const map: Record<string, number> = { 大前天: -3, 前天: -2, 昨天: -1, 昨日: -1, 今天: 0, 今日: 0, 明天: 1, 后天: 2, 大后天: 3 };
    return { resolved: fmtDay(addDays(base, map[m[0]] ?? 0)), kind: "day" };
  });
  for (const m of source.matchAll(/(上上周|上周|下周|这周|本周)(星期)?([一二三四五六日天])?/g)) {
    const fullPhrase = m[0];
    const head = m[1]!;
    const wdChar = m[3];
    const weeksOffset = head === "上周" || head === "上上周" ? -1 : head === "下周" ? 1 : 0;
    if (head === "上上周" && wdChar === undefined) continue;
    const curDow = base.getUTCDay();
    const curWeekMon = addDays(base, curDow === 0 ? -6 : 1 - curDow);
    if (wdChar === undefined) {
      if (head === "这周" || head === "本周") continue;
      const mon = addDays(curWeekMon, weeksOffset * 7);
      hits.push({ pos: m.index ?? 0, end: (m.index ?? 0) + fullPhrase.length, phrase: fullPhrase, resolved: `${fmtDay(mon)}..${fmtDay(addDays(mon, 6))}`, kind: "range" });
      continue;
    }
    const targetDow = ZH_WEEKDAY[wdChar]!;
    const targetMon = addDays(curWeekMon, weeksOffset * 7);
    const target = addDays(targetMon, targetDow === 0 ? 6 : targetDow - 1);
    hits.push({ pos: m.index ?? 0, end: (m.index ?? 0) + fullPhrase.length, phrase: fullPhrase, resolved: fmtDay(target), kind: "day" });
  }
  const ZH_NUM: Record<string, number> = { 一: 1, 两: 2, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 半: 0.5 };
  collect(/(?:\d+|[一二两三四五六七八九十半]+)\s*(?:个)?(?:月|星期|周|天)\s*(?:前|后)/g, (m) => {
    const numMatch = m[0].match(/\d+|[一二两三四五六七八九十半]/);
    const raw = numMatch ? numMatch[0] : "1";
    const n = /\d+/.test(raw) ? Number(raw) : (ZH_NUM[raw] ?? 1);
    const dir = m[0].includes("前") ? -1 : 1;
    let out: Date;
    if (m[0].includes("月")) out = addCalendarMonthsClamped(base, dir * n);
    else if (m[0].includes("周") || m[0].includes("星期")) out = addDays(base, dir * n * 7);
    else out = addDays(base, dir * n);
    return { resolved: fmtDay(out), kind: "day" };
  });
  collect(/上个月|下个月/g, (m) => {
    const out = addCalendarMonthsClamped(base, m[0] === "下个月" ? 1 : -1);
    return { resolved: out.toISOString().slice(0, 7), kind: "month" };
  });

  hits.sort((a, b) => (a.pos !== b.pos ? a.pos - b.pos : (b.end - b.pos) - (a.end - a.pos)));
  const covered: Array<[number, number]> = [];
  const results: RelativeTimeResolution[] = [];
  const seen = new Set<string>();
  for (const h of hits) {
    if (covered.some(([s, e]) => h.pos >= s && h.end <= e)) continue;
    covered.push([h.pos, h.end]);
    const key = `${h.phrase.toLowerCase()}|${h.resolved}`;
    if (seen.has(key)) continue;
    seen.add(key);
    results.push({ phrase: h.phrase, resolved: h.resolved, kind: h.kind });
    if (results.length >= maxItems) break;
  }
  return results;
}

/**
 * Renders compact ` (time ref: "phrase"=resolved)` suffixes for a line, or ""
 * when no relative phrase is present.
 * 生成紧凑的 ` (time ref: "phrase"=resolved)` 行尾注解；无相对短语时返回空串。
 */
export function renderRelativeTimeNotes(text: string, anchorIso: string | undefined, maxItems = 2): string {
  const items = resolveRelativeTimes(text, anchorIso, maxItems);
  if (items.length === 0) return "";
  return ` (time ref: ${items.map((it) => `"${it.phrase}"=${it.resolved}`).join(", ")})`;
}

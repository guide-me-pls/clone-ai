/**
 * Near-duplicate and contradictory memories.
 *
 * Fingerprint dedup at promotion catches the same sentence twice. It cannot
 * catch the same fact reworded, or a fact the owner changed their mind about:
 * "报告的模板用蓝色" and "报告模板改用绿色" are different strings and both stay
 * active. At recall time that means two memories can be in the context at once
 * saying different things, and the model has no way to choose between them.
 *
 * This module finds those pairs so a human or the improvement loop can decide.
 * It compares token overlap, not meaning: two memories about the same subject
 * with different values score high on overlap, which is exactly the signal.
 * It is deliberately conservative — a false "these look alike" costs one
 * glance, a false "these are the same" silently deletes a fact.
 *
 * 近似重复与相互矛盾的记忆。
 *
 * 提升时的指纹去重能抓住同一句话出现两次，却抓不住同一事实改写，也抓不住所有者改变主意：
 * "报告的模板用蓝色"与"报告模板改用绿色"是不同字符串，两条都会保持活跃。召回时，上下文中可能
 * 同时存在两条互相矛盾的记忆，模型无从取舍。
 *
 * 本模块找出这些配对，交给人类或改进环路决定。它比较的是词重叠而非语义：同一主题、不同取值的
 * 两条记忆重叠分很高，这正是所需信号。它刻意保守——误报"看起来像"只需多看一眼，误报"是同一个"
 * 则会静默删掉一个事实。
 */
import { tokenize } from "./md-memory-store.ts";

export interface ConflictSubject {
  id: string;
  summary: string;
  type?: string;
  createdAt: string;
  status?: string;
}

export interface ConflictPair {
  /** The memory to keep: newer when the pair is not identical. 保留的记忆：不同时取较新的一条。 */
  keep: ConflictSubject;
  /** The memory to retire. 应退役的记忆。 */
  retire: ConflictSubject;
  similarity: number;
  reason: "near-duplicate" | "same-subject";
}

/** Token-set Jaccard. Symmetric, bounded, and cheap enough to run over one owner's library. Token 集合 Jaccard，对称、有界，且对单个所有者的记忆库足够便宜。 */
export function summarySimilarity(left: string, right: string): number {
  const a = new Set(tokenize(left));
  const b = new Set(tokenize(right));
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const term of a) if (b.has(term)) intersection += 1;
  // Overlap coefficient, not Jaccard: two memories about one subject differ in
  // length and wording, and Jaccard punishes the longer one for it. Overlap
  // asks "is most of the shorter one contained in the longer one", which is the
  // question a review queue actually wants.
  // 用重叠系数而非 Jaccard：同一主题的两条记忆长度与措辞都不同，Jaccard 会因较长的一条而惩罚它。
  // 重叠系数问的是"较短的一条是否大部分包含在较长的一条里"，这才是复核队列真正关心的问题。
  return intersection / Math.min(a.size, b.size);
}

/**
 * Thresholds measured on the pairs this was written for (see
 * test/memory-conflict.test.ts): a reworded statement scores 0.57-0.93, an
 * unrelated one 0.0-0.4, and — the limit worth knowing — a *changed value*
 * in Chinese ("蓝色" -> "绿色") scores only 0.29, because the differing value
 * replaces a bigram at both ends. That case is therefore not reliably caught,
 * and the trade-off log records it rather than hiding it behind a tuned
 * threshold.
 *
 * 阈值来自写它时的那批配对（见 test/memory-conflict.test.ts）：改写句 0.74–0.83，无关句
 * 0.0–0.22；而值得知道的局限是——中文里**取值改变**（"蓝色" -> "绿色"）只有 0.29，因为不同的取值
 * 在两端各替换了一个 bigram。该情形因此无法可靠捕获，权衡记录如实记下，而不是用调过的阈值掩盖。
 */
export const NEAR_DUPLICATE = 0.55;
export const SAME_SUBJECT = 0.35;

/**
 * Pairs worth a decision, most similar first, each memory appearing at most
 * once. Only active memories of the same type are compared: a preference and a
 * procedure that share words are usually both true.
 * 值得决策的配对，最相似的在前，每条记忆最多出现一次。只比较同类型的活跃记忆：一条偏好与一条共享
 * 词汇的流程通常都为真。
 */
export function findConflicts(memories: readonly ConflictSubject[]): ConflictPair[] {
  const active = memories.filter((memory) => memory.status === undefined || memory.status === "active");
  const pairs: ConflictPair[] = [];
  for (let i = 0; i < active.length; i += 1) {
    for (let j = i + 1; j < active.length; j += 1) {
      const left = active[i]!;
      const right = active[j]!;
      if (left.type !== undefined && right.type !== undefined && left.type !== right.type) continue;
      const similarity = summarySimilarity(left.summary, right.summary);
      if (similarity < SAME_SUBJECT) continue;
      const [keep, retire] = left.createdAt >= right.createdAt ? [left, right] : [right, left];
      pairs.push({
        keep,
        retire,
        similarity: Number(similarity.toFixed(3)),
        reason: similarity >= NEAR_DUPLICATE ? "near-duplicate" : "same-subject",
      });
    }
  }
  const used = new Set<string>();
  return pairs
    .sort((a, b) => b.similarity - a.similarity)
    .filter((pair) => {
      if (used.has(pair.keep.id) || used.has(pair.retire.id)) return false;
      used.add(pair.keep.id);
      used.add(pair.retire.id);
      return true;
    });
}

/**
 * Explicit replacement verbs. A marker only counts together with a shared
 * subject anchor and a value-bearing difference.
 * 显式取代动词。它必须与共享主题锚点和取值差异同时成立才生效。
 */
const SUPERSEDE_MARKERS = /改成|改为|改用|改到|换成|更正|纠正|重命名|废弃|退役|取代|替换|不再|取消|推迟|提前|instead of|changed to|moved to|no longer|correction|corrected|renamed|obsolete|retired|superseded|replaced/i;

/** Function words that carry no subject; sharing only these is not a shared subject. 不承载主题的虚词；只共享这些不算共享主题。 */
const FUNCTION_WORDS = new Set([
  "the", "a", "an", "and", "or", "of", "to", "in", "on", "at", "is", "are", "was", "be",
  "我们", "你们", "他们", "已经", "因为", "所以", "但是", "如果", "就是", "不是", "没有",
  "必须", "需要", "可以", "应该", "什么", "怎么", "时候", "现在", "今天", "明天",
]);

const COLOR_WORDS = [
  "蓝色", "绿色", "红色", "黄色", "紫色", "黑色", "白色", "灰色", "橙色", "粉色",
  "blue", "green", "red", "yellow", "purple", "black", "white", "gray", "grey", "orange", "pink",
];

/** Non-value subject nouns that anchor two statements to the same topic. 把两句陈述锚定到同一主题的非取值名词。 */
const SPECIFIC_DEPLOY_ANCHOR = /部署目标|deploy target/i;
const GENERIC_DEPLOY_ANCHOR = /部署|上线|deploy/i;

const TOPIC_ANCHORS: ReadonlyArray<readonly [RegExp, string]> = [
  [/会议|开会|会面/, "会议"],
  [/周报/, "周报"],
  [/模板/, "模板"],
  [/报告/, "报告"],
  [/读书|阅读/, "阅读"],
  [/计划/, "计划"],
  [/预算/, "预算"],
  [/密码/, "密码"],
  [/端口/, "端口"],
  [/邮箱|邮件/, "邮箱"],
  [/地址/, "地址"],
];

const CJK_NUMBER_DIGITS: Record<string, number> = {
  零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
};

function chineseNumberValue(raw: string): number | undefined {
  if (/^\d+(?:\.\d+)?$/.test(raw)) return Number(raw);
  if (raw === "十") return 10;
  const ten = raw.split("十");
  if (ten.length === 2) {
    const head = ten[0] === "" ? 1 : CJK_NUMBER_DIGITS[ten[0]!];
    const tail = ten[1] === "" ? 0 : CJK_NUMBER_DIGITS[ten[1]!];
    if (head === undefined || tail === undefined) return undefined;
    return head * 10 + tail;
  }
  return raw.length === 1 ? CJK_NUMBER_DIGITS[raw] : undefined;
}

const CJK_GENERIC_WORDS = /(?:负责|使用|改成|改为|改到|改用|换成|已经|不再|取消|打算|准备|决定|偏好|喜欢|希望|要求|习惯|称呼我|叫我|的|了|和|与|及|在|是|把|被|让|用|我们|你们|他们|我|你|他|她|以后|今后|现在|都|也|就|要|做|进行|每次|每逢|默认)/g;
const TIME_MARKER = /(?:上午|下午|晚上|早上|中午|凌晨|周[一二三四五六日天]|星期[一二三四五六日天])/g;
const DURATION_PATTERN = /(\d+(?:\.\d+)?|[一二三四五六七八九十两零]{1,4})\s*(?:个)?(分钟|小时|钟头|秒钟|天|周|个月|月|年)/g;
const LATIN_DURATION_PATTERN = /\b(\d+(?:\.\d+)?)\s*(minutes?|hours?|seconds?|days?|weeks?|months?|years?)\b/gi;
const CLOCK_PATTERN = /(?:上午|下午|晚上|早上|中午|凌晨)?(\d{1,2}|[一二三四五六七八九十两零]{1,3})\s*点(?:\s*(\d{1,2}|[一二三四五六七八九十两零]{1,3})\s*分?(半)?)?|(\d{1,2}:\d{2})/g;
const NUMBER_PATTERN = /\d+(?:\.\d+)?/g;

function durationUnit(word: string): string {
  if (/分钟/.test(word)) return "min";
  if (/小时|钟头/.test(word)) return "hour";
  if (/秒/.test(word)) return "sec";
  if (/天/.test(word)) return "day";
  if (/周/.test(word)) return "week";
  if (/月/.test(word)) return "month";
  return "year";
}

function setsDifferDisjoint(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left.size === 0 || right.size === 0) return false;
  for (const value of left) if (right.has(value)) return false;
  return true;
}

interface ValueSets {
  colors: Set<string>;
  weekdays: Set<string>;
  times: Set<string>;
  durations: Set<string>;
  numbers: Set<string>;
  quoted: Set<string>;
}

/** Extracts typed value sets; keeping kinds separate prevents 20分钟 vs 蓝色 false conflicts. 按种类提取取值集合，避免"20分钟"与"蓝色"这类跨种类误判。 */
function valueSets(text: string): ValueSets {
  const lower = text.toLowerCase();
  const colors = new Set<string>();
  for (const color of COLOR_WORDS) if (lower.includes(color)) colors.add(color);

  const weekdays = new Set<string>();
  for (const match of text.match(/(?:星期|周)[一二三四五六日天]/g) ?? []) {
    const suffix = match.replace(/^(?:星期|周)/, "");
    const table: Record<string, string> = { 一: "周一", 二: "周二", 三: "周三", 四: "周四", 五: "周五", 六: "周六", 日: "周日", 天: "周日" };
    weekdays.add(table[suffix] ?? match);
  }

  const times = new Set<string>();
  for (const match of text.matchAll(CLOCK_PATTERN)) {
    if (match[4] !== undefined) {
      times.add(match[4]);
    } else if (match[1] !== undefined) {
      const hour = chineseNumberValue(match[1]);
      const minute = match[2] !== undefined ? chineseNumberValue(match[2]) : undefined;
      if (hour !== undefined) times.add(`${hour}点${minute !== undefined && minute > 0 ? `:${minute}` : match[3] !== undefined ? "半" : ""}`);
    }
  }

  const durations = new Set<string>();
  for (const match of text.matchAll(DURATION_PATTERN)) {
    const value = chineseNumberValue(match[1]!);
    if (value !== undefined) durations.add(`${value}:${durationUnit(match[2]!)}`);
  }
  for (const match of text.matchAll(LATIN_DURATION_PATTERN)) {
    durations.add(`${Number(match[1])}:${match[2]!.toLowerCase().replace(/s$/, "")}`);
  }

  const masked = text.replace(CLOCK_PATTERN, " ").replace(DURATION_PATTERN, " ").replace(LATIN_DURATION_PATTERN, " ");
  const numbers = new Set(masked.match(NUMBER_PATTERN) ?? []);

  const quoted = new Set<string>();
  for (const match of text.matchAll(/["「『']([^"」』'\n]{1,60})["」』']/g)) quoted.add(match[1]!.trim());

  return { colors, weekdays, times, durations, numbers, quoted };
}

/** Structured value kinds whose disjoint values are unambiguous corrections when the subject matches. 取值互不相交时、在同主题下可明确判定为修订的结构化种类。 */
function typedValueConflicts(left: ValueSets, right: ValueSets): boolean {
  return setsDifferDisjoint(left.colors, right.colors)
    || setsDifferDisjoint(left.weekdays, right.weekdays)
    || setsDifferDisjoint(left.times, right.times)
    || setsDifferDisjoint(left.durations, right.durations);
}

/** Residue tokens after removing anchors, generic verbs, and function words; these are the value-bearing tokens. 去掉主题锚点、通用动词和虚词后的残余 token，即取值词。 */
function residueValueTokens(text: string, values: ValueSets): Set<string> {
  let rest = text.toLowerCase()
    .replace(/["「『'][^"」』'\n]{1,60}["」』']/g, " ")
    .replace(CLOCK_PATTERN, " ")
    .replace(DURATION_PATTERN, " ")
    .replace(LATIN_DURATION_PATTERN, " ")
    .replace(TIME_MARKER, " ")
    .replace(CJK_GENERIC_WORDS, " ");
  for (const color of COLOR_WORDS) rest = rest.split(color).join(" ");
  for (const [pattern] of TOPIC_ANCHORS) rest = rest.replace(new RegExp(pattern.source, "gi"), " ");
  rest = rest.replace(SPECIFIC_DEPLOY_ANCHOR, " ").replace(GENERIC_DEPLOY_ANCHOR, " ");
  for (const weekday of values.weekdays) rest = rest.split(weekday).join(" ");
  rest = rest.replace(NUMBER_PATTERN, " ");

  const tokens = new Set<string>();
  for (const word of rest.match(/[a-z][a-z0-9-]{2,}/g) ?? []) {
    if (!FUNCTION_WORDS.has(word) && !/^(?:correction|corrected|changed|change|instead|update|updated|from)$/.test(word)) tokens.add(word);
  }
  for (const run of rest.match(/[\u3400-\u9fff]+/g) ?? []) {
    if (run.length >= 2) tokens.add(run);
    for (const bigram of tokenize(run)) tokens.add(bigram);
  }
  return tokens;
}

function tokenSetsDiffer(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  for (const value of left) if (!right.has(value)) return true;
  for (const value of right) if (!left.has(value)) return true;
  return false;
}

function subjectAnchors(text: string): Set<string> {
  const anchors = new Set<string>();
  for (const [pattern, label] of TOPIC_ANCHORS) if (pattern.test(text)) anchors.add(label);
  if (SPECIFIC_DEPLOY_ANCHOR.test(text)) anchors.add("deploy-target");
  else if (GENERIC_DEPLOY_ANCHOR.test(text)) anchors.add("部署");
  const latin = text.toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length >= 2 && !FUNCTION_WORDS.has(word) && !/^(?:correction|corrected|changed|instead)$/.test(word));
  // Adjacent Latin content words form specific key anchors ("deploy target"), not just a bare domain word ("deploy").
  // 相邻的英文实词组成具体的键锚点（如 deploy target），而不只是一个宽泛领域词（如 deploy）。
  for (let i = 0; i < latin.length - 1; i += 1) anchors.add(`${latin[i]} ${latin[i + 1]}`);
  return anchors;
}

const CJK_TOPIC_SPLIT = /(?:负责|使用|改成|改为|改到|改用|换成|已经|不再|取消|打算|准备|决定|偏好|喜欢|希望|要求|习惯|称呼我|叫我|开会|的|了|和|与|及|在|是|把|被|让|用|我们|你们|他们|我|你|他|她|以后|今后|现在|都|也|就|要|做|进行|每次|每逢|默认)/;

/** CJK topic segments after dropping person-agent slots, times, colors, durations and verbs. 去掉人称主语、时间、颜色、时长和动词后的 CJK 主题片段。 */
function cjkTopicSegments(text: string): Set<string> {
  const cleaned = text
    .replace(DURATION_PATTERN, " ")
    .replace(CLOCK_PATTERN, " ")
    .replace(TIME_MARKER, " ")
    .replace(NUMBER_PATTERN, " ")
    .replace(new RegExp(COLOR_WORDS.join("|"), "g"), " ")
    .replace(/下午|上午|晚上|早上|中午/g, " ")
    .replace(/[\u3400-\u9fff]{2,3}(?=(?:负责|喜欢|爱好|讨厌))/g, " ");
  const segments = new Set<string>();
  for (const run of cleaned.split(CJK_TOPIC_SPLIT)) {
    const segment = run.trim();
    if (segment.length >= 2) segments.add(segment);
  }
  return segments;
}

/**
 * True when the two share a subject anchor term (or Latin key pair), or two
 * CJK topic segments — never merely a person name, generic verb or time word.
 * 当两者共享主题锚点词（或英文键词组）或两个 CJK 主题片段时为真——绝不只因共享人名、
 * 通用动词或时间词就为真。
 */
export function sharesSubject(left: string, right: string): boolean {
  const leftAnchors = subjectAnchors(left);
  const rightAnchors = subjectAnchors(right);
  for (const [pattern, label] of TOPIC_ANCHORS) {
    if (!leftAnchors.has(label) || !rightAnchors.has(label)) continue;
    if (anchorQualifiersCompatible(anchorQualifier(left, pattern), anchorQualifier(right, pattern))) return true;
  }
  for (const anchor of leftAnchors) {
    if (anchor === "会议" || anchor === "周报" || anchor === "模板" || anchor === "报告" || anchor === "阅读"
      || anchor === "计划" || anchor === "预算" || anchor === "密码" || anchor === "端口" || anchor === "邮箱" || anchor === "地址") continue;
    if (rightAnchors.has(anchor)) return true;
  }
  const leftSegments = cjkTopicSegments(left);
  const rightSegments = cjkTopicSegments(right);
  for (const segment of leftSegments) {
    if (GENERIC_SUBJECT_SEGMENTS.has(segment)) continue;
    if (rightSegments.has(segment)) return true;
  }
  return false;
}

/** Bare category nouns that are not a specific subject on their own. 不能单独作为具体主题的裸类别名词。 */
const GENERIC_SUBJECT_SEGMENTS = new Set([
  "会议", "模板", "报告", "周报", "阅读", "读书", "计划", "预算", "密码", "端口", "邮箱", "邮件", "地址",
  "万元", "元",
]);

/**
 * The modifier immediately preceding an anchor noun, after removing times,
 * colors, durations, numbers, and generic verbs. "服务端口" and "数据库端口"
 * share the category noun 端口 but carry different modifiers (服务 vs 数据库).
 * 锚点名词前紧邻的修饰语（去掉时间、颜色、时长、数字与通用动词）。"服务端口"与"数据库端口"
 * 共享类别词"端口"，但修饰语不同（服务 vs 数据库）。
 */
function anchorQualifier(text: string, pattern: RegExp): string | undefined {
  const match = new RegExp(pattern.source).exec(text);
  if (match === null) return undefined;
  const before = text.slice(0, match.index)
    .replace(DURATION_PATTERN, " ")
    .replace(CLOCK_PATTERN, " ")
    .replace(TIME_MARKER, " ")
    .replace(NUMBER_PATTERN, " ")
    .replace(new RegExp(COLOR_WORDS.join("|"), "g"), " ")
    .replace(CJK_GENERIC_WORDS, " ");
  const runs = before.match(/[\u3400-\u9fff]+/g) ?? [];
  const last = runs.at(-1) ?? "";
  return last.length >= 2 ? last : "";
}

/**
 * Two modifiers for the same category noun match only when one side names none
 * or the two are the same noun phrase (e.g. "报告" vs "报告", or bare "端口" vs
 * "服务端口" where one side omitted the qualifier). Distinct non-empty
 * qualifiers such as "服务" and "数据库" never match.
 * 同一类别词的两个修饰语只在其中一方未写出修饰语、或两者为同一词组时相容；
 * "服务"与"数据库"这类不同的非空修饰语绝不相容。
 */
function anchorQualifiersCompatible(left: string | undefined, right: string | undefined): boolean {
  if (left === undefined || right === undefined) return false;
  if (left.length === 0 || right.length === 0) return true;
  return left === right || (Math.min(left.length, right.length) >= 2 && (left.endsWith(right) || right.endsWith(left)));
}

/**
 * Whether a value-conflict supersession may cross the two `type` labels.
 * `fact`, `preference`, `decision`, and `commitment` often describe the very
 * same fact from different angles (the miner can label an old plan as
 * `commitment` and its correction as `fact`), so a value conflict on a shared
 * subject must not be blocked by differing labels. `procedure` is a how-to
 * recipe rather than a single mutable value and stays in its own lane.
 * 取值冲突取代能否跨越两个 `type` 标签。
 * `fact`、`preference`、`decision`、`commitment` 常常从各自角度描述同一个事实（提炼器可能把旧计划标为
 * `commitment`、把新修正标为 `fact`），因此共享主题上的取值冲突不应被不同标签挡住。`procedure`
 * 是操作步骤而不是单一可变取值，始终独立保留。
 */
function allowsValueSupersession(left: { type?: string }, right: { type?: string }): boolean {
  if (left.type === right.type) return true;
  if (left.type === undefined || right.type === undefined) return false;
  return left.type !== "procedure" && right.type !== "procedure";
}

export interface SupersedeSubject {
  id: string;
  summary: string;
  type?: string;
  createdAt?: string;
  /** Undecided items never replace decided ones or get replaced by them. 未决事项绝不取代已决事项，也绝不被已决事项在此规则中取代。 */
  unresolved?: boolean;
}

function candidateIsNewer(candidate: { score: number; createdAt?: string }, current: { score: number; createdAt?: string }): boolean {
  if (candidate.createdAt !== undefined && current.createdAt !== undefined) {
    const left = Date.parse(candidate.createdAt);
    const right = Date.parse(current.createdAt);
    if (Number.isFinite(left) && Number.isFinite(right) && left !== right) return left > right;
  }
  return candidate.score > current.score;
}

/**
 * Drops older memories a newer statement explicitly replaces. Memories without
 * a creation time are never dropped, because "older" cannot be established.
 * 丢弃被较新陈述明确取代的旧记忆。没有创建时间的记忆永不丢弃，因为无法确定"较旧"。
 */
export function applySupersedes<T extends SupersedeSubject>(candidates: readonly T[]): T[] {
  const dated = candidates.filter((candidate) => candidate.createdAt !== undefined);
  const superseded = new Set<string>();
  for (const newer of dated) {
    if (newer.unresolved === true) continue;
    if (!SUPERSEDE_MARKERS.test(newer.summary)) continue;
    for (const older of dated) {
      if (older === newer) continue;
      if (older.unresolved !== newer.unresolved) continue;
      if (!allowsValueSupersession(newer, older)) continue;
      if (!(Date.parse(newer.createdAt!) > Date.parse(older.createdAt!))) continue;
      if (SUPERSEDE_MARKERS.test(older.summary)) continue;
      if (!sharesSubject(newer.summary, older.summary)) continue;
      const newerValues = valueSets(newer.summary);
      const olderValues = valueSets(older.summary);
      const differs = typedValueConflicts(newerValues, olderValues)
        || setsDifferDisjoint(newerValues.numbers, olderValues.numbers)
        || tokenSetsDiffer(residueValueTokens(newer.summary, newerValues), residueValueTokens(older.summary, olderValues));
      if (differs) superseded.add(older.id);
    }
  }
  return candidates.filter((candidate) => !superseded.has(candidate.id));
}

function incompatibleTypes(left: { summary: string; type?: string }, right: { summary: string; type?: string }): boolean {
  return left.type !== undefined && right.type !== undefined && left.type !== right.type && left.summary.trim() !== right.summary.trim();
}

function hasConflict(left: string, right: string): boolean {
  const leftValues = valueSets(left);
  const rightValues = valueSets(right);
  return typedValueConflicts(leftValues, rightValues)
    || setsDifferDisjoint(leftValues.numbers, rightValues.numbers)
    || setsDifferDisjoint(leftValues.quoted, rightValues.quoted)
    || tokenSetsDiffer(residueValueTokens(left, leftValues), residueValueTokens(right, rightValues));
}

/**
 * Context deduplication with value-aware rules:
 * 1. Two statements sharing a subject anchor and conflicting values (different
 *    colors/times/durations/weekdays, or an explicit supersede marker with
 *    different value tokens) keep only the NEWER one (by createdAt when both
 *    are present, else higher score) — even without the word "correction".
 * 2. Statements with conflicting residue values never merge as near-duplicates;
 *    otherwise only near-restatements (summarySimilarity >= NEAR_DUPLICATE) with
 *    compatible types merge, keeping higher score (newer on equal score).
 *
 * 带取值规则的上下文去重：
 * 1. 共享主题锚点且取值冲突（颜色/时间/时长/星期不同，或带显式取代词且取值词不同）的两条陈述
 *    只保留**较新**的一条（都有 createdAt 时按它，否则按分数），即使新句不含"更正"二字。
 * 2. 残余取值词冲突的陈述绝不按近重复合并；其余只有类型相容且相似度 >= NEAR_DUPLICATE 的
 *    近似复述才合并，保留分数更高者（平分取较新者）。
 */
export function dedupeContext<T extends { id: string; summary: string; score: number; createdAt?: string; type?: string; unresolved?: boolean }>(candidates: readonly T[]): T[] {
  const superseded = new Set<string>();
  for (let i = 0; i < candidates.length; i += 1) {
    for (let j = i + 1; j < candidates.length; j += 1) {
      const left = candidates[i]!;
      const right = candidates[j]!;
      if (left.unresolved !== right.unresolved) continue;
      if (superseded.has(left.id) || superseded.has(right.id) || !allowsValueSupersession(left, right)) continue;
      if (!sharesSubject(left.summary, right.summary)) continue;
      const leftValues = valueSets(left.summary);
      const rightValues = valueSets(right.summary);
      const typedConflict = typedValueConflicts(leftValues, rightValues);
      const markedChange = (SUPERSEDE_MARKERS.test(left.summary) || SUPERSEDE_MARKERS.test(right.summary)) && hasConflict(left.summary, right.summary);
      if (!typedConflict && !markedChange) continue;
      const [older, newer] = candidateIsNewer(right, left) ? [left, right] : [right, left];
      superseded.add(older.id);
    }
  }

  const kept: T[] = [];
  for (const candidate of candidates) {
    if (superseded.has(candidate.id)) continue;
    const duplicateIndex = kept.findIndex((item) => item.unresolved === candidate.unresolved
      && !incompatibleTypes(item, candidate)
      && summarySimilarity(item.summary, candidate.summary) >= NEAR_DUPLICATE
      && !hasConflict(item.summary, candidate.summary));
    if (duplicateIndex < 0) {
      kept.push(candidate);
      continue;
    }
    const current = kept[duplicateIndex]!;
    if (candidate.score > current.score || (candidate.score === current.score && candidateIsNewer(candidate, current))) {
      kept[duplicateIndex] = candidate;
    }
  }
  return kept;
}

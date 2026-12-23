/**
 * Pure query-term expansion and typo recovery helpers for lexical recall.
 *
 * Nothing here touches SQLite or the network: callers pass candidate terms and
 * supply a synchronous prefix callback so the store stays in control of its
 * database connection.
 *
 * 词法召回的纯函数查询词扩展与拼写纠错工具。
 *
 * 本模块不访问 SQLite 也不访问网络：调用方传入候选词，并提供同步前缀查询回调，
 * 使存储层始终掌控自己的数据库连接。
 */

export interface TermExpansionPlan {
  /**
   * Map from original query token (lowercase) to variant -> credit weight
   * (1.0 for itself, 0.9 for US/UK spelling, 0.85 for inflection).
   * 原查询词（小写）到其变体与权重的映射（自身 1.0、英美拼写 0.9、词形变形 0.85）。
   */
  variantWeights: ReadonlyMap<string, ReadonlyMap<string, number>>;
  /**
   * All distinct candidate terms to query in SQLite `memory_terms` (includes original tokens).
   * 所有需要在 SQLite `memory_terms` 表中查询的去重候选词（含原始查询词）。
   */
  candidateTerms: string[];
}

const MAX_VARIANTS_PER_TERM = 24;
const MAX_CANDIDATE_TERMS = 400;

/**
 * Explicit US-to-UK spelling pairs. Deliberately a word list rather than a
 * blind `or -> our` rewrite so words like `world` or `work` never become
 * `wourld` or `wourk`.
 * 显式的英美拼写词对。刻意用词表而不是盲目全局替换 `or -> our`，避免把 `world` 或 `work`
 * 错改成 `wourld` 或 `wourk`。
 */
const US_UK_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["color", "colour"], ["colors", "colours"], ["colored", "coloured"], ["coloring", "colouring"],
  ["favorite", "favourite"], ["favorites", "favourites"],
  ["flavor", "flavour"], ["flavors", "flavours"],
  ["honor", "honour"], ["honors", "honours"], ["honored", "honoured"],
  ["behavior", "behaviour"], ["behaviors", "behaviours"],
  ["humor", "humour"], ["neighbor", "neighbour"], ["neighbors", "neighbours"], ["neighborhood", "neighbourhood"],
  ["labor", "labour"], ["labors", "labours"],
  ["organize", "organise"], ["organization", "organisation"], ["organizations", "organisations"],
  ["recognize", "recognise"], ["realize", "realise"], ["realized", "realised"],
  ["specialize", "specialise"], ["specialized", "specialised"],
  ["memorize", "memorise"], ["memorized", "memorised"],
  ["center", "centre"], ["centers", "centres"], ["centered", "centred"],
  ["theater", "theatre"], ["theaters", "theatres"],
  ["meter", "metre"], ["meters", "metres"], ["liter", "litre"], ["liters", "litres"],
  ["practice", "practise"], ["practiced", "practised"],
  ["traveled", "travelled"], ["traveling", "travelling"], ["traveler", "traveller"], ["travelers", "travellers"],
  ["canceled", "cancelled"], ["canceling", "cancelling"],
  ["defense", "defence"], ["license", "licence"], ["program", "programme"], ["programs", "programmes"],
  ["dialog", "dialogue"], ["catalog", "catalogue"], ["gray", "grey"],
  ["mom", "mum"],
];

const SPELLING_EQUIVALENTS: ReadonlyMap<string, ReadonlySet<string>> = (() => {
  const map = new Map<string, Set<string>>();
  const add = (a: string, b: string): void => {
    if (!map.has(a)) map.set(a, new Set());
    map.get(a)!.add(b);
  };
  for (const [us, uk] of US_UK_PAIRS) {
    add(us, uk);
    add(uk, us);
  }
  const suffixRules: ReadonlyArray<readonly [string, string]> = [
    ["ization", "isation"], ["izations", "isations"],
    ["izing", "ising"], ["ized", "ised"], ["izes", "ises"], ["ize", "ise"],
  ];
  for (const key of [...map.keys()]) {
    for (const [from, to] of suffixRules) {
      if (key.endsWith(from) && key.length > from.length + 1) {
        const other = `${key.slice(0, -from.length)}${to}`;
        add(key, other);
        add(other, key);
      }
    }
  }
  return map;
})();

/**
 * Returns the singular stem for regular plural endings while leaving `ss` and
 * `us` endings untouched.
 * 为规则复数词尾返回单数词干，同时不改动 `ss` 与 `us` 结尾的词。
 */
function pluralBase(word: string): string | undefined {
  if (word.endsWith("ies") && word.length > 4) return `${word.slice(0, -3)}y`;
  if (word.endsWith("es") && word.length > 4 && /(?:s|x|z|ch|sh)es$/.test(word)) return word.slice(0, -2);
  if (word.endsWith("s") && !word.endsWith("ss") && !word.endsWith("us") && word.length > 3) return word.slice(0, -1);
  return undefined;
}

/**
 * Generates conservative stem candidates for a word ending in `ing` or `ed`,
 * handling silent-e restoration (`making -> make`, `moved -> move`) and
 * doubled consonants (`running -> run`, `stopped -> stop`).
 * 为 `ing` 或 `ed` 结尾的词生成保守词干集合，处理去 e 还原（`making -> make`、`moved -> move`）
 * 与双写辅音（`running -> run`、`stopped -> stop`）。
 */
function verbStemsFromParticiple(word: string, suffix: "ing" | "ed"): string[] {
  if (suffix === "ed" && word.endsWith("ied") && word.length > 5) {
    return [`${word.slice(0, -3)}y`];
  }
  const stems = new Set<string>();
  const add = (c: string): void => {
    if (c.length >= 3 && /^[a-z]+$/.test(c)) stems.add(c);
  };
  const raw = word.slice(0, -suffix.length);
  add(raw);
  if (suffix === "ed") {
    // placed -> place (drop only final d), played -> play (drop ed).
    // placed 去掉末尾 d 得 place，played 去掉 ed 得 play。
    add(word.slice(0, -1));
  } else if (raw.length >= 3 && !"aeiou".includes(raw.at(-1)!)) {
    // making -> make (silent e restoration on reasonable short/medium roots).
    // making 补回静音 e 得 make。
    add(`${raw}e`);
  }
  const last = raw.at(-1);
  if (raw.length >= 4 && last !== undefined && last === raw.at(-2) && !"aeiou".includes(last)) {
    // running / stopped -> run / stop (undo doubled final consonant).
    // running / stopped 去掉双写末尾辅音得 run / stop。
    add(raw.slice(0, -1));
  }
  return [...stems];
}

const NON_DERIVED_MENT_WORDS = new Set([
  "tournament", "tournaments", "comment", "comments", "moment", "moments",
  "document", "documents", "element", "elements", "segment", "segments",
  "fragment", "fragments",
]);

/**
 * Expands one stem into common verb inflections without exploding the variant
 * count (`make -> makes, making`; `play -> plays, playing, played`).
 * 把一个词干展开为常见动词变形，并控制变体数量不膨胀（如 `make -> makes, making`）。
 */
function addVerbForms(stem: string, into: Map<string, number>, weight: number): void {
  const put = (candidate: string): void => {
    if (candidate.length < 3 || into.has(candidate)) return;
    into.set(candidate, weight);
  };
  put(stem);
  put(`${stem}s`);
  if (stem.endsWith("e") && stem !== "be") {
    put(`${stem.slice(0, -1)}ing`);
    put(`${stem}d`);
  } else {
    put(`${stem}ing`);
    put(`${stem}ed`);
    if (stem.length >= 5) put(`${stem}ment`);
  }
}

/**
 * Builds the variant weights and deduplicated candidate-term list for lexical
 * recall. Original tokens always keep weight 1 and are never dropped.
 * 构建词法召回的变体权重表与去重候选词列表。原词始终保持权重 1 且绝不会被丢弃。
 */
export function expandInflectionAndSpellingTerms(terms: readonly string[]): TermExpansionPlan {
  const variantWeights = new Map<string, ReadonlyMap<string, number>>();
  const candidateTerms: string[] = [];
  const seenCandidates = new Set<string>();

  const pushCandidate = (term: string): void => {
    if (candidateTerms.length >= MAX_CANDIDATE_TERMS || seenCandidates.has(term)) return;
    seenCandidates.add(term);
    candidateTerms.push(term);
  };

  for (const raw of terms) {
    if (typeof raw !== "string") continue;
    const word = raw.toLowerCase();
    if (word.length === 0) continue;
    pushCandidate(word);
    if (!/^[a-z]{3,}$/.test(word)) {
      variantWeights.set(word, new Map([[word, 1]]));
      continue;
    }

    const weights = new Map<string, number>([[word, 1]]);
    const inflections = new Map<string, number>();
    const putInflection = (candidate: string): void => {
      if (candidate.length >= 3 && /^[a-z]+$/.test(candidate) && candidate !== word) {
        inflections.set(candidate, 0.85);
      }
    };

    if (word.endsWith("ies") && word.length > 4) {
      // hobbies -> hob -> hobby; studies -> stud -> study.
      // hobbies 去掉 -ies 得 hob，加 y 还原为 hobby（studies 同理得 study）。
      const stem = `${word.slice(0, -3)}y`;
      for (const item of [stem, `${stem}s`, `${stem}ing`, `${stem}ed`]) putInflection(item);
    } else if (word.endsWith("ing") && word.length > 5) {
      for (const stem of verbStemsFromParticiple(word, "ing")) {
        const local = new Map<string, number>();
        addVerbForms(stem, local, 0.85);
        for (const [candidate] of local) putInflection(candidate);
      }
    } else if (word.endsWith("ed") && word.length > 4) {
      for (const stem of verbStemsFromParticiple(word, "ed")) {
        const local = new Map<string, number>();
        addVerbForms(stem, local, 0.85);
        for (const [candidate] of local) putInflection(candidate);
      }
    } else if (word.endsWith("es") && word.length > 4 && !word.endsWith("ss") && !word.endsWith("us")) {
      const base = word.slice(0, -2);
      putInflection(base);
      putInflection(word.slice(0, -1));
      if (base.endsWith("e")) {
        const local = new Map<string, number>();
        addVerbForms(word.slice(0, -1), local, 0.85);
        for (const [candidate] of local) putInflection(candidate);
      }
      putInflection(`${base}es`);
    } else {
      const singular = pluralBase(word);
      if (singular !== undefined) putInflection(singular);
      if (!word.endsWith("s") && !word.endsWith("ly") && !word.endsWith("ing") && word.length >= 3) putInflection(`${word}s`);
      if (/(?:s|x|z|ch|sh)$/.test(word)) putInflection(`${word}es`);
      if (word.endsWith("ments") && word.length > 7 && !NON_DERIVED_MENT_WORDS.has(word)) {
        const local = new Map<string, number>();
        addVerbForms(word.slice(0, -6), local, 0.85);
        for (const [candidate] of local) putInflection(candidate);
      } else if (word.endsWith("ment") && word.length > 6 && !NON_DERIVED_MENT_WORDS.has(word)) {
        const local = new Map<string, number>();
        addVerbForms(word.slice(0, -4), local, 0.85);
        for (const [candidate] of local) putInflection(candidate);
      } else if (word.endsWith("ation") && word.length > 6) {
        putInflection(`${word.slice(0, -5)}e`);
      }
      if (/(?:ize|ise|ate|ify)$/.test(word) && word.length >= 5) {
        const local = new Map<string, number>();
        addVerbForms(word, local, 0.85);
        for (const [candidate] of local) putInflection(candidate);
      }
    }

    for (const [candidate, w] of inflections) {
      if (weights.size >= MAX_VARIANTS_PER_TERM - 4) break;
      weights.set(candidate, w);
    }

    const spellingTargets = SPELLING_EQUIVALENTS.get(word);
    if (spellingTargets !== undefined) {
      for (const target of spellingTargets) {
        if (weights.size >= MAX_VARIANTS_PER_TERM) break;
        weights.set(target, 0.9);
      }
    }
    for (const [candidate, w] of [...weights.entries()]) {
      if (w !== 0.9) continue;
      const plural = `${candidate}s`;
      if (weights.size < MAX_VARIANTS_PER_TERM && !weights.has(plural)) weights.set(plural, 0.9);
    }

    for (const candidate of weights.keys()) pushCandidate(candidate);
    variantWeights.set(word, weights);
  }

  return { variantWeights, candidateTerms };
}

/**
 * Computes bounded Levenshtein distance using two rolling rows with an early
 * exit when every cell in a row exceeds `maxDistance`.
 * 用双数组滚动 DP 计算受限 Levenshtein 距离，当某一行所有单元格都超过 `maxDistance` 时提前返回 false。
 */
export function editDistanceWithin(a: string, b: string, maxDistance: number): boolean {
  if (maxDistance < 0) return false;
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > maxDistance) return false;
  if (a.length === 0 || b.length === 0) return Math.max(a.length, b.length) <= maxDistance;

  let prev = new Array<number>(b.length + 1);
  let curr = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j += 1) prev[j] = j;

  for (let i = 1; i <= a.length; i += 1) {
    curr[0] = i;
    let rowMin = curr[0];
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const value = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
      curr[j] = value;
      if (value < rowMin) rowMin = value;
    }
    if (rowMin > maxDistance) return false;
    const swap = prev;
    prev = curr;
    curr = swap;
  }
  return prev[b.length]! <= maxDistance;
}

/**
 * Exact Levenshtein distance for ranking the small shortlist that already
 * passed `editDistanceWithin`. Short strings only.
 * 为已通过 `editDistanceWithin` 的小候选集计算精确 Levenshtein 距离（仅用于排序短字符串）。
 */
function exactLevenshtein(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, index) => index);
  let curr = new Array<number>(b.length + 1);
  for (let i = 1; i <= a.length; i += 1) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    [prev, curr] = [curr, prev];
  }
  return prev[b.length]!;
}

/**
 * Suggests spelling corrections for zero-hit query words using a synchronous
 * prefix lookup callback. Only corrections with edit distance <= 1 (words of
 * length <= 7) or <= 2 (length >= 8) are returned, sorted by (distance asc,
 * length-difference asc, alphabetical asc), at most 2 per word. Words without a
 * valid correction are omitted from the returned map.
 * 用同步前缀查询回调为零命中的查询词给出拼写纠正建议。仅返回编辑距离 <= 1（长度 <= 7）
 * 或 <= 2（长度 >= 8）的纠正，按（距离升序、长度差升序、字母序）排序，每词最多 2 个。
 * 没有合适纠正的词不会出现在返回 Map 中。
 */
export function recoverUnknownTermSpellings(options: {
  unknownTerms: readonly string[];
  queryCandidates: (prefix: string) => string[];
}): Map<string, string[]> {
  const result = new Map<string, string[]>();
  const seenWords = new Set<string>();

  for (const raw of options.unknownTerms) {
    const u = raw.toLowerCase();
    if (!/^[a-z]{5,}$/.test(u) || seenWords.has(u)) continue;
    seenWords.add(u);

    const maxDist = u.length >= 8 ? 2 : 1;
    const rawCandidates = options.queryCandidates(u.slice(0, 3));
    const ranked: Array<{ word: string; dist: number; lenDiff: number }> = [];
    const seenCandidates = new Set<string>();

    for (const candidateRaw of rawCandidates) {
      if (typeof candidateRaw !== "string") continue;
      const candidate = candidateRaw.toLowerCase();
      if (!/^[a-z]{4,}$/.test(candidate) || candidate === u || seenCandidates.has(candidate)) continue;
      seenCandidates.add(candidate);
      const lenDiff = Math.abs(candidate.length - u.length);
      if (lenDiff > 2 || lenDiff > maxDist) continue;
      if (!editDistanceWithin(u, candidate, maxDist)) continue;
      ranked.push({ word: candidate, dist: exactLevenshtein(u, candidate), lenDiff });
    }

    ranked.sort((left, right) => left.dist - right.dist || left.lenDiff - right.lenDiff || left.word.localeCompare(right.word));
    const picks = ranked.slice(0, 2).map((item) => item.word);
    if (picks.length > 0) result.set(u, picks);
  }
  return result;
}

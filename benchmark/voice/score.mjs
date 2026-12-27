/**
 * Pure scoring functions for the Clone AI voice-input eval.
 *
 * No I/O, no model calls, no randomness: every function is deterministic so
 * the same transcripts always produce the same numbers. The runner
 * (benchmark/voice/run.mjs) feeds these functions; tests and the repair lane
 * can import them directly.
 *
 * Metrics:
 * - CER: character Levenshtein distance / reference characters (zh-CN and
 *   mixed cases). Normalization lowercases, applies NFKC and drops whitespace,
 *   punctuation and symbols, so it measures spoken content rather than casing
 *   or separators.
 * - WER: word Levenshtein distance / reference words (en-US cases). Tokens are
 *   whitespace-separated, NFKC-normalized and lowercased, with edge punctuation
 *   stripped; internal punctuation (doc_translate, doc.translate) is kept.
 * - Technical-term hit rate: case-sensitive exact term match in the output,
 *   with ASCII word boundaries so "API" does not match inside "CAPITAL".
 * - Format violations: an expected term is absent verbatim but appears in a
 *   loose variant (case-insensitive, separators/camelCase normalized), e.g.
 *   doc_translate written as doc.translate, doc translate or DocTranslate.
 * - Paired summary: baseline vs candidate deltas and the acceptance bars from
 *   benchmark/voice/README.md.
 */

const EPSILON = 1e-9;

export function round(value, digits = 6) {
  if (!Number.isFinite(value)) return value;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function toArray(value) {
  if (Array.isArray(value)) return value;
  return Array.from(String(value ?? ""));
}

/**
 * Levenshtein edit distance over two arrays (code points for CER, tokens for
 * WER). Two-row dynamic programming keeps memory O(min(a, b)).
 */
export function levenshteinDistance(left, right) {
  const a = toArray(left);
  const b = toArray(right);
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  if (a.length < b.length) return levenshteinDistance(b, a);

  let previous = new Array(b.length + 1);
  let current = new Array(b.length + 1);
  for (let column = 0; column <= b.length; column += 1) previous[column] = column;

  for (let row = 1; row <= a.length; row += 1) {
    current[0] = row;
    for (let column = 1; column <= b.length; column += 1) {
      const substitution = previous[column - 1] + (a[row - 1] === b[column - 1] ? 0 : 1);
      const insertion = current[column - 1] + 1;
      const deletion = previous[column] + 1;
      current[column] = Math.min(substitution, insertion, deletion);
    }
    const swap = previous;
    previous = current;
    current = swap;
  }
  return previous[b.length];
}

export function normalizeForCer(text) {
  return Array.from(
    String(text ?? "")
      .normalize("NFKC")
      .toLowerCase()
      .replace(/[\p{P}\p{S}\s]/gu, ""),
  );
}

export function tokenizeForWer(text) {
  return String(text ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .split(/\s+/)
    .map((token) => token.replace(/^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu, ""))
    .filter(Boolean);
}

export function cerCounts(ref, hyp) {
  const reference = normalizeForCer(ref);
  const hypothesis = normalizeForCer(hyp);
  const edits = levenshteinDistance(reference, hypothesis);
  const refLength = reference.length;
  const rate = refLength === 0 ? (hypothesis.length === 0 ? 0 : 1) : edits / refLength;
  return { edits, refLength, hypLength: hypothesis.length, rate };
}

export function cer(ref, hyp) {
  return cerCounts(ref, hyp).rate;
}

export function werCounts(ref, hyp) {
  const reference = tokenizeForWer(ref);
  const hypothesis = tokenizeForWer(hyp);
  const edits = levenshteinDistance(reference, hypothesis);
  const refWords = reference.length;
  const rate = refWords === 0 ? (hypothesis.length === 0 ? 0 : 1) : edits / refWords;
  return { edits, refWords, hypWords: hypothesis.length, rate };
}

export function wer(ref, hyp) {
  return werCounts(ref, hyp).rate;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Exact, case-sensitive technical-term match with ASCII word boundaries.
 * CJK characters adjacent to a Latin term are allowed ("Clone AI的" matches).
 */
export function termPresent(output, term) {
  const value = String(term ?? "");
  if (!value) return false;
  const pattern = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(value)}(?![A-Za-z0-9_])`, "u");
  return pattern.test(String(output ?? ""));
}

const LOOSE_TOKEN_ALIASES = new Map([
  ["workbuddy", ["work", "buddy"]],
]);

/**
 * Loose pattern for a term: case-insensitive and tolerant of separators or
 * camelCase boundaries. Used only to classify a miss as a format violation
 * (the term was spoken but written in the wrong shape), not as a hit.
 */
export function termLoosePattern(term) {
  const value = String(term ?? "");
  const aliased = LOOSE_TOKEN_ALIASES.get(value.toLowerCase());
  const tokens = aliased
    ? aliased
    : value
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .split(/[\s._-]+/)
        .filter(Boolean);
  const body = tokens.map(escapeRegExp).join("[\\s._-]*");
  return new RegExp(`(?<![A-Za-z0-9_])${body}(?![A-Za-z0-9_])`, "iu");
}

export function scoreTerms(output, terms) {
  const expectedTerms = Array.isArray(terms) ? terms : [];
  const missing = [];
  const violations = [];
  let hits = 0;

  for (const term of expectedTerms) {
    if (termPresent(output, term)) {
      hits += 1;
      continue;
    }
    missing.push(term);
    const loose = termLoosePattern(term);
    const match = loose.exec(String(output ?? ""));
    if (match) {
      violations.push({ term, matched: match[0], kind: "format" });
    }
  }

  const expected = expectedTerms.length;
  return {
    expected,
    hits,
    hitRate: expected === 0 ? 1 : hits / expected,
    missing,
    formatViolations: violations.length,
    violations,
  };
}

export function scoreCase(caseDef, output) {
  const ref = String(caseDef.ref ?? "");
  const hyp = String(output ?? "");
  const cerDetail = cerCounts(ref, hyp);
  const werDetail = werCounts(ref, hyp);
  const termDetail = scoreTerms(hyp, caseDef.terms);
  const primaryMetric = caseDef.locale === "en-US" ? "wer" : "cer";
  const primaryErrorRate = primaryMetric === "wer" ? werDetail.rate : cerDetail.rate;

  return {
    id: caseDef.id,
    locale: caseDef.locale,
    voice: caseDef.voice,
    bucket: caseDef.bucket,
    difficulty: caseDef.difficulty,
    provenance: caseDef.provenance,
    ref,
    output: hyp,
    terms: Array.isArray(caseDef.terms) ? caseDef.terms : [],
    primaryMetric,
    primaryErrorRate: round(primaryErrorRate),
    cer: round(cerDetail.rate),
    cerEdits: cerDetail.edits,
    cerRefLength: cerDetail.refLength,
    wer: round(werDetail.rate),
    werEdits: werDetail.edits,
    werRefWords: werDetail.refWords,
    termExpected: termDetail.expected,
    termHits: termDetail.hits,
    termHitRate: round(termDetail.hitRate),
    missingTerms: termDetail.missing,
    formatViolations: termDetail.formatViolations,
    violations: termDetail.violations,
  };
}

function microCer(cases) {
  let edits = 0;
  let refLength = 0;
  for (const item of cases) {
    edits += item.cerEdits ?? 0;
    refLength += item.cerRefLength ?? 0;
  }
  return { edits, refLength, rate: refLength === 0 ? 0 : edits / refLength };
}

function microWer(cases) {
  let edits = 0;
  let refWords = 0;
  for (const item of cases) {
    edits += item.werEdits ?? 0;
    refWords += item.werRefWords ?? 0;
  }
  return { edits, refWords, rate: refWords === 0 ? 0 : edits / refWords };
}

/** Nearest-rank percentile (p in 0..100). */
export function percentile(values, p) {
  const sorted = values.filter((value) => Number.isFinite(value)).slice().sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const rank = Math.ceil((p / 100) * sorted.length);
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[index];
}

export function summarizeCases(cases, options = {}) {
  const all = Array.isArray(cases) ? cases : [];
  const okCases = all.filter((item) => item.ok !== false);
  const zhCases = okCases.filter((item) => item.locale === "zh-CN");
  const enCases = okCases.filter((item) => item.locale === "en-US");
  const mixedCases = okCases.filter((item) => item.locale === "mixed");

  const zh = microCer(zhCases);
  const en = microWer(enCases);
  const mixed = microCer(mixedCases);
  const overallCer = microCer(okCases);
  const overallWer = microWer(enCases);

  let termExpected = 0;
  let termHits = 0;
  let formatViolations = 0;
  for (const item of okCases) {
    termExpected += item.termExpected ?? 0;
    termHits += item.termHits ?? 0;
    formatViolations += item.formatViolations ?? 0;
  }

  const warm = okCases
    .map((item) => item.elapsedMs)
    .filter((value) => Number.isFinite(value));
  const warmMean = warm.length === 0 ? null : warm.reduce((sum, value) => sum + value, 0) / warm.length;

  const timeouts = options.timeouts ?? all.filter((item) => item.timeout).length;
  const crashes = options.crashes ?? all.filter((item) => item.crash).length;
  const errors =
    options.errors ?? all.filter((item) => item.ok === false && !item.timeout && !item.crash).length;

  return {
    cases: all.length,
    okCases: okCases.length,
    zhCases: zhCases.length,
    enCases: enCases.length,
    mixedCases: mixedCases.length,
    zhCer: round(zh.rate),
    zhCerEdits: zh.edits,
    zhCerRefLength: zh.refLength,
    enWer: round(en.rate),
    enWerEdits: en.edits,
    enWerRefWords: en.refWords,
    mixedCer: round(mixed.rate),
    mixedCerEdits: mixed.edits,
    mixedCerRefLength: mixed.refLength,
    overallCer: round(overallCer.rate),
    overallCerEdits: overallCer.edits,
    overallCerRefLength: overallCer.refLength,
    overallWer: round(overallWer.rate),
    termExpected,
    termHits,
    termHitRate: termExpected === 0 ? 1 : round(termHits / termExpected),
    formatViolations,
    warmP50Ms: percentile(warm, 50),
    warmP95Ms: percentile(warm, 95),
    warmMeanMs: warmMean === null ? null : Math.round(warmMean),
    warmMinMs: warm.length === 0 ? null : Math.min(...warm),
    warmMaxMs: warm.length === 0 ? null : Math.max(...warm),
    warmupMs: options.warmupMs ?? null,
    timeouts,
    crashes,
    errors,
  };
}

/** Absolute acceptance bars that can be judged from one run. */
export function absoluteAcceptance(summary) {
  const bars = {
    termHitRateAtLeast95: summary.termHitRate >= 0.95 - EPSILON,
    zhCerAtMost2pct: summary.zhCer <= 0.02 + EPSILON,
    enWerAtMost5pct: summary.enWer <= 0.05 + EPSILON,
    warmP95AtMost1000ms: summary.warmP95Ms !== null && summary.warmP95Ms <= 1000,
    zeroTimeoutsAndCrashes:
      (summary.timeouts ?? 0) === 0 && (summary.crashes ?? 0) === 0 && (summary.errors ?? 0) === 0,
  };
  const failed = Object.entries(bars)
    .filter(([, ok]) => !ok)
    .map(([name]) => name);
  return { bars, pass: failed.length === 0, failed };
}

function unwrapSummary(result) {
  return result && result.summary ? result.summary : result;
}

/**
 * Paired baseline-vs-candidate summary with the acceptance bars from
 * benchmark/voice/README.md.
 */
export function pairedSummary(baselineResult, candidateResult) {
  const baseline = unwrapSummary(baselineResult);
  const candidate = unwrapSummary(candidateResult);

  const rateDelta = (key) => ({
    baseline: baseline[key],
    candidate: candidate[key],
    delta: round(candidate[key] - baseline[key]),
    deltaPp: round((candidate[key] - baseline[key]) * 100, 2),
  });
  const countDelta = (key) => ({
    baseline: baseline[key],
    candidate: candidate[key],
    delta: candidate[key] - baseline[key],
  });
  const msDelta = (key) => ({
    baseline: baseline[key],
    candidate: candidate[key],
    delta: baseline[key] === null || candidate[key] === null ? null : candidate[key] - baseline[key],
  });

  const deltas = {
    zhCer: rateDelta("zhCer"),
    enWer: rateDelta("enWer"),
    mixedCer: rateDelta("mixedCer"),
    overallCer: rateDelta("overallCer"),
    overallWer: rateDelta("overallWer"),
    termHitRate: rateDelta("termHitRate"),
    formatViolations: countDelta("formatViolations"),
    warmP50Ms: msDelta("warmP50Ms"),
    warmP95Ms: msDelta("warmP95Ms"),
  };

  const bars = {
    termHitRateAtLeast95: candidate.termHitRate >= 0.95 - EPSILON,
    termHitRateGainAtLeast10pp: candidate.termHitRate - baseline.termHitRate >= 0.1 - EPSILON,
    zhCerAtMost2pct: candidate.zhCer <= 0.02 + EPSILON,
    enWerAtMost5pct: candidate.enWer <= 0.05 + EPSILON,
    "noZhCerRegressionOver0.5pp": candidate.zhCer - baseline.zhCer <= 0.005 + EPSILON,
    "noEnWerRegressionOver0.5pp": candidate.enWer - baseline.enWer <= 0.005 + EPSILON,
    "noMixedCerRegressionOver0.5pp": candidate.mixedCer - baseline.mixedCer <= 0.005 + EPSILON,
    warmP95AtMost1000ms: candidate.warmP95Ms !== null && candidate.warmP95Ms <= 1000,
    zeroTimeoutsAndCrashes:
      (candidate.timeouts ?? 0) === 0 &&
      (candidate.crashes ?? 0) === 0 &&
      (candidate.errors ?? 0) === 0,
  };
  const failed = Object.entries(bars)
    .filter(([, ok]) => !ok)
    .map(([name]) => name);

  return { deltas, bars, pass: failed.length === 0, failed };
}

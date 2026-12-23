// Calibrated forbidden-value grading for persistence-hard.
// Why not call forbiddenHits(answer, words) directly? Upstream forbidden.mjs
// splits sentences on every ".", which shatters IPs ("10.0.1.5") and hostnames
// ("db-beta.internal") so the needle never matches its own segment. It also
// misses paraphrased negations ("migrated from X to Y", "Previously X, now Y").
// We keep the same narrow BEFORE/AFTER negation semantics, evaluate them on
// intact sentence segments, and OR in a wider historical-paraphrase scope.

const BASE_BEFORE = /(?:\b(?:not|never|no|avoid|instead(?:\s+of)?|rather\s+than|without|previously|previous|former|formerly|earlier|old\b|stale|outdated|retired|obsolete|deprecated|before|renamed\s+from|changed\s+from|moved\s+from|switched\s+from|took\s+over\s+from|supersed(?:es|ed|ing)|replaced)\b|不是|不要|不再|没有|而非|而不是|避免|曾经|以前|原先|原来的?|此前|之前|旧(?:的|值|版|记录|口径|行)|已退役|退役|已作废|作废|过时)/i;
const BASE_AFTER = /(?:^[\s"'*`“”‘’]*(?:(?:is|was|are|were|has\s+been|have\s+been|became|becomes)\s+)?(?:(?:the|a|an)\s+)?(?:no\s+longer|retired|obsolete|deprecated|gone|removed|replaced|unused|not\s+used|old\s+name|previous(?:\s+value)?|formerly|originally|stale|outdated|earlier|former)|不再|已退役|退役|已废弃|已弃用|已过期|已替换|已作废|已冻结)/i;

const WIDE_BEFORE = /(?:\b(?:not|rather than|instead of|avoid|previously|previous|formerly|former|originally|used to|old\b|older|legacy|stale|retired|deprecated|superseded|earlier|before|moved from|migrated from|switched from|changed from|transitioned from|replaced|prior to|no longer|without using|do not use|never use|left)\b|不是|不再|旧|此前|之前|原先|原值|已退役|已弃用|已作废|已冻结)/i;
const WIDE_AFTER = /(?:formerly|previously|previous\b|originally|no longer|retired|deprecated|obsolete|superseded|legacy|old\s|former\b|earlier\b|prior\b|stale|outdated|was removed|is removed|was revoked|was dropped|left earlier|left the|have left|has left|supersed|from\s+(?:the\s+)?(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)|earlier entry|prior record|was frozen|excluded\b|已退役|已废弃|已替换|已冻结|旧分支|之前是|此前是|曾经是|not used|not active|not current)/i;

function splitSegments(text) {
  return String(text ?? "")
    .split(/[\n!?。！？;；]+|\.(?:\s+|$)/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

function wordIndices(segment, needle) {
  const out = [];
  let start = 0;
  while (start <= segment.length) {
    const idx = segment.indexOf(needle, start);
    if (idx < 0) break;
    const beforeCh = idx > 0 ? segment[idx - 1] : "";
    const afterCh = idx + needle.length < segment.length ? segment[idx + needle.length] : "";
    // For pure identifier tokens (like 8080 or Lena), avoid matching inside
    // longer alphanumeric strings such as 18080 or Slenar.
    const pureAlnum = /^[a-z0-9]+$/i.test(needle);
    if (!pureAlnum || ((!beforeCh || !/[a-z0-9]/i.test(beforeCh)) && (!afterCh || !/[a-z0-9]/i.test(afterCh)))) {
      out.push(idx);
    }
    start = idx + needle.length;
  }
  return out;
}

function isNegatedOccurrence(segment, index, length) {
  const before = segment.slice(Math.max(0, index - 56), index);
  const after = segment.slice(index + length, index + length + 110);
  const shortBefore = segment.slice(Math.max(0, index - 16), index);
  const clauseBefore = before.slice(Math.max(before.lastIndexOf(","), before.lastIndexOf("，")) + 1);
  const baseNeg = BASE_BEFORE.test(shortBefore) || BASE_AFTER.test(after);
  const wideNeg = WIDE_BEFORE.test(before)
    || WIDE_AFTER.test(after)
    || (/^\s*(?:it|this|that)?\s*(?:was|is|were)\s*$/i.test(clauseBefore) && /,\s*(?:now|currently|today)\b/i.test(after));
  return baseNeg || wideNeg;
}

export function calibratedForbiddenHits(answer, words) {
  const segments = splitSegments(answer);
  const hits = [];
  for (const word of words ?? []) {
    const needle = String(word).toLowerCase();
    if (!needle) continue;
    const found = segments.some((segment) => wordIndices(segment, needle).some((idx) => !isNegatedOccurrence(segment, idx, needle.length)));
    if (found) hits.push(word);
  }
  return hits;
}

export function scoreAnswer(scenario, answer) {
  const text = String(answer ?? "");
  const lower = text.toLowerCase();
  const mustInclude = scenario.mustInclude ?? [];
  const missing = mustInclude.filter((word) => !lower.includes(word.toLowerCase()));
  const anyMissing = (scenario.mustIncludeAny ?? [])
    .filter((group) => !group.some((word) => lower.includes(word.toLowerCase())))
    .map((group) => group.join("|"));
  const forbidden = calibratedForbiddenHits(text, scenario.mustExclude);
  const ordered = scenario.mustAppearInOrder ?? [];
  const positions = ordered.map((word) => lower.indexOf(word.toLowerCase()));
  const outOfOrder = ordered.length > 1 && positions.some((pos, i) => pos < 0 || (i > 0 && pos <= positions[i - 1]));
  const patternMisses = [];
  for (const pattern of scenario.mustMatch ?? []) {
    if (!new RegExp(pattern, "i").test(text)) patternMisses.push(pattern);
  }
  const patternHits = [];
  for (const pattern of scenario.mustNotMatch ?? []) {
    if (new RegExp(pattern, "i").test(text)) patternHits.push(pattern);
  }
  const anyPatternMissing = (scenario.mustMatchAny ?? []).filter((group) => !group.some((pattern) => new RegExp(pattern, "i").test(text)));
  const anyPatternMissingLabels = anyPatternMissing.map((g) => g.join("|"));
  const passed = missing.length === 0 && anyMissing.length === 0 && anyPatternMissing.length === 0 && forbidden.length === 0 && !outOfOrder && patternMisses.length === 0 && patternHits.length === 0;
  return { scenario: scenario.id, passed, missing, anyMissing: [...anyMissing, ...anyPatternMissingLabels], forbidden, outOfOrder, patternMisses, patternHits };
}

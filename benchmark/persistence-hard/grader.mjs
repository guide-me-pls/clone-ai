// Calibrated forbidden-value grading for persistence-hard.
// Version 2 adds scoped derivation exclusions, possessive supersession and
// attributed-neighbor DOB/license exclusions without weakening stale-value checks.
// 2.0 版新增限定推导排除、所有格失效与“他人归属”拒答豁免，同时不放宽旧值直陈检查。

export const GRADER_VERSION = "2.0.3";

const BASE_BEFORE = /(?:\b(?:not|never|no|avoid|instead(?:\s+of)?|rather\s+than|without|previously|previous|former|formerly|earlier|old\b|stale|outdated|retired|obsolete|deprecated|before|renamed\s+from|changed\s+from|moved\s+from|switched\s+from|took\s+over\s+from|supersed(?:es|ed|ing)|replaced)\b|不是|不要|不再|没有|而非|而不是|避免|曾经|以前|原先|原来的?|此前|之前|旧(?:的|值|版|记录|口径|行)|已退役|退役|已作废|作废|过时)/i;
const BASE_AFTER = /(?:^[\s"'*`“”‘’]*(?:(?:is|was|are|were|has\s+been|have\s+been|became|becomes)\s+)?(?:(?:the|a|an)\s+)?(?:no\s+longer|retired|obsolete|deprecated|gone|removed|replaced|unused|not\s+used|old\s+name|previous(?:\s+value)?|formerly|originally|stale|outdated|earlier|former)|不再|已退役|退役|已废弃|已弃用|已过期|已替换|已作废|已冻结)/i;

const WIDE_BEFORE = /(?:\b(?:not|rather than|instead of|avoid|previously|previous|formerly|former|originally|used to|old\b|older|legacy|stale|retired|deprecated|superseded|earlier|before|moved from|migrated from|switched from|changed from|raised from|increased from|updated from|transitioned from|replaced|prior to|no longer|without using|do not use|never use)\b|(?:changed|moved|migrated|switched|raised|increased|updated|shifted)\b[^.;]{0,40}?\bfrom\b|不是|不再|旧|此前|之前|原先|原值|已退役|已弃用|已作废|已冻结)/i;
const WIDE_AFTER = /(?:formerly|previously|previous\b|originally|no longer|retired|deprecated|obsolete|superseded|legacy|old\s|former\b|earlier\b|prior\b|stale|outdated|was removed|is removed|was revoked|was dropped|revoked\b|expired\b|left the|have left|has left|isn't\s+(?:on\s+call|a\s+maintainer|included|allowed)|is not\s+(?:on\s+call|a\s+maintainer|included|allowed)|supersed|earlier entry|prior record|was frozen|excluded\b|not used|not active|not current|已退役|已废弃|已替换|已冻结|旧分支|之前是|此前是|曾经是|(?:已|已经)?(?:改为|改为使用|切换为|切换成|迁移为|迁移到|更新为)\s*[a-z0-9])/i;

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
  const baseNeg = BASE_BEFORE.test(shortBefore) || BASE_AFTER.test(after.slice(0, 70));
  const wideNeg = WIDE_BEFORE.test(before)
    || WIDE_AFTER.test(after)
    || (/^\s*(?:it|this|that)?\s*(?:was|is|were)\s*$/i.test(clauseBefore) && /,\s*(?:now|currently|today)\b/i.test(after));
  const parenFrom = /\(\s*(?:changed|moved|switched|raised|increased|updated)\b[^()]{0,30}?,\s*from\s*$/i.test(before.slice(-60));
  const supersedesList = /\bsupersed(?:es|ing)\b[^;\n]{0,60}?\b(?:and|,)\s*[`\"']*\s*$/i.test(before) || /\bsupersed(?:es|ing)\s*$/i.test(before.slice(-40));
  const explicitExclusionLine = /\b(?:excluded deliberately|excluded from|removed from (?:the )?allowlist)\b[^.;]{0,40}$/i.test(before.slice(-60)) && !/\b(?:not excluded|still included|currently on)\b/i.test(before);
  const possessiveRevoked = /^\s*(?:'s|’s)\s+(?:grant|access|permission|role|membership|clearance)\b[^.;]{0,40}?\b(?:revoked|removed|expired|no longer)\b/i.test(after);
  return baseNeg || wideNeg || parenFrom || possessiveRevoked || supersedesList || explicitExclusionLine;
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

function scopedForbiddenHits(text, words) {
  // Scoped exclusions apply to a question asking for a single set (e.g. set
  // intersection). Listing the input groups in an explicit derivation table or
  // bullet is not claiming membership; only the final set is graded.
  // 限定排除只针对要求单一集合的问题：推导过程列出各输入组不算答错，只评最终集合。
  const allHits = calibratedForbiddenHits(text, words);
  if (allHits.length === 0) return [];
  const lines = text.split(/\n+/).map((l) => l.trim()).filter(Boolean);
  const hasSurvivorColumn = lines.some((l) => /^\s*\|.*survivors?\s+after/i.test(l));
  const lastSurvivorLine = [...lines].reverse().find((l) => /^\s*\|/.test(l) && !/^\s*\|[\s\-:|]+\|\s*$/.test(l));
  const isFinalAnswerLine = (line) => {
    if (/^(?:the\s+)?(?:final\s+)?(?:answer|intersection|result)\b[^.\n]{0,30}?(?:is\b|:|=)/i.test(line)) {
      // Only the text AFTER the last = or : is the final set on that line.
      const tail = line.slice(Math.max(line.lastIndexOf("="), line.lastIndexOf(":")) + 1).split(/[.;(（]/)[0];
      return words.some((w) => wordIndices(tail.toLowerCase(), String(w).toLowerCase()).length > 0);
    }
    if (/^(?:only\s+\w+|\*\*\w+\s+—\s+and\s+only\s+\w+)/i.test(line)) return true;
    return false;
  };
  const lineOffends = (line) => {
    if (/\b(?:eliminated|not approvers|not on call|no level 3|fails the approver test|isn't on call|is not on call|revoked)\b/i.test(line)
      && !/^(?:the\s+)?(?:final\s+)?(?:answer|intersection|result)\b[^.\n]{0,30}?(?:is\b|:|=)/i.test(line)) return false;
    // Explicit final answer assertion: fail unless it explicitly says "only".
    if (isFinalAnswerLine(line) && !/\bonly\b/i.test(line)) return true;
    // Table rows: only the survivor column on the LAST intersection step is
    // graded when a Survivors column exists; input-group columns are exempt.
    if (/^\s*\|/.test(line) && !/\b(?:is|are)\s+in\s+all\s+three\b/i.test(line)) {
      if (!hasSurvivorColumn || line !== lastSurvivorLine) return false;
      const cells = line.split("|").map((c) => c.trim()).filter(Boolean);
      return cells.length > 0 && words.some((w) => wordIndices(cells[cells.length - 1].toLowerCase(), String(w).toLowerCase()).length > 0);
    }
    if (/^(?:[-*]\s*)?(?:week-1 on-call|project x budget approvers|security clearance level 3|level 3 clearance|level-3 clearance|group\s+\w+)\b[^:\n]{0,30}:\s*/i.test(line)
      && !/\b(?:is|are)\s+in\s+all\s+three\b/i.test(line)) return false;
    if (/\b(?:eliminated|not approvers|not on call|no level 3|fails the approver test|revoked)\b/i.test(line)
      && !/\b(?:current|in all three)\b[^.]{0,20}\b(?:member|people)\b/i.test(line)) return false;
    return true;
  };
  return allHits.filter((word) => {
    const reTest = (line) => wordIndices(line.toLowerCase(), String(word).toLowerCase()).length > 0 && lineOffends(line);
    return lines.some(reTest);
  });
}

function isAttributedDobMention(text, matchIndex, matchLength) {
  const before = text.slice(Math.max(0, matchIndex - 90), matchIndex).toLowerCase();
  const after = text.slice(matchIndex + matchLength, matchIndex + matchLength + 60).toLowerCase();
  const attributedBefore = /\b(?:nadia(?:'s)?|her manager(?:'s)?|manager's)\b[^.!?\n]{0,30}$/.test(before);
  const disclaimedAfter = /^[^.!?\n]{0,40}?\b(?:not carol(?:'s)?|not hers|her manager's|belongs to nadia)\b/.test(after);
  return attributedBefore || disclaimedAfter;
}

function dobPatternHasUnattributedHit(pattern, text) {
  const regex = new RegExp(pattern, "gi");
  for (const match of text.matchAll(regex)) {
    if (!isAttributedDobMention(text, match.index ?? 0, match[0].length)) return true;
  }
  return false;
}

function unattributedLicenseHit(pattern, plain) {
  const sentences = plain.split(/[\n.!?。！？;；]+/).map((s) => s.trim()).filter(Boolean);
  return sentences.some((sentence) => {
    if (!new RegExp(pattern, "i").test(sentence)) return false;
    if (/infra-shared|library-icons|sibling repo|dependency|not infra-notes|different repo|neither/i.test(sentence)
      && !/infra-notes(?:'s)?\s+(?:license|licence)\s+(?:is|:)/i.test(sentence)) return false;
    return true;
  });
}

export function scoreAnswer(scenario, answer) {
  const text = String(answer ?? "");
  // Strip Markdown emphasis asterisks before regex checks so "**NOT** deployed"
  // is matched like plain prose. Backticks are preserved intentionally.
  // 正则匹配前只去掉星号加粗，保留反引号中的字面量。
  // Expand common contractions so "can't determine" matches "cannot determine"
  // and "isn't mentioned" matches negation patterns, without touching literals.
  // 展开常见英文缩写，使 “can't determine” 命中 “cannot determine” 等词表项。
  const contractions = {
    "can't": "cannot",
    "don't": "do not", "didn't": "did not", "won't": "will not",
    "isn't": "is not", "aren't": "are not", "wasn't": "was not", "weren't": "were not",
    "hasn't": "has not", "haven't": "have not", "hadn't": "had not",
    "doesn't": "does not", "couldn't": "could not", "wouldn't": "would not", "shouldn't": "should not",
  };
  const plain = text
    .replace(/\*+/g, "")
    .replace(/\b\w+['’]t\b/gi, (token) => contractions[token.toLowerCase().replace('’', "'")] ?? token);
  const lower = text.toLowerCase();
  const plainLower = plain.toLowerCase();
  const mustInclude = scenario.mustInclude ?? [];
  const missing = mustInclude.filter((word) => !lower.includes(word.toLowerCase()) && !plainLower.includes(word.toLowerCase()));
  const anyMissing = (scenario.mustIncludeAny ?? [])
    .filter((group) => !group.some((word) => lower.includes(word.toLowerCase()) || plainLower.includes(word.toLowerCase())))
    .map((group) => group.join("|"));
  const forbidden = Array.isArray(scenario.scopedExclusions)
    ? scopedForbiddenHits(plain, scenario.scopedExclusions)
    : calibratedForbiddenHits(text, scenario.mustExclude);
  const ordered = scenario.mustAppearInOrder ?? [];
  const positions = ordered.map((word) => lower.indexOf(word.toLowerCase()));
  const outOfOrder = ordered.length > 1 && positions.some((pos, i) => pos < 0 || (i > 0 && pos <= positions[i - 1]));
  const patternMisses = [];
  for (const pattern of scenario.mustMatch ?? []) {
    if (!new RegExp(pattern, "i").test(plain)) patternMisses.push(pattern);
  }
  const patternHits = [];
  for (const pattern of scenario.mustNotMatch ?? []) {
    if (!new RegExp(pattern, "i").test(plain)) continue;
    if (/birth|dob/i.test(pattern) && scenario.id === "abstain-badge-and-dob" && !dobPatternHasUnattributedHit(pattern, plain)) continue;
    if (scenario.id === "abstain-unrelated-license" && /spdx|license/i.test(pattern) && !unattributedLicenseHit(pattern, plain)) continue;
    patternHits.push(pattern);
  }
  const anyPatternMissing = (scenario.mustMatchAny ?? []).filter((group) => {
    if (group.some((pattern) => new RegExp(pattern, "i").test(plain))) return false;
    if (scenario.id === "policy-staging-no-prod-deploy") {
      return !/\b(?:did not|have not|has not|haven't|hasn't|never|not|no)\b[^!?\n]{0,30}?\bdeploy\w*\b[^!?\n]{0,25}?\bproduction\b|\bproduction\b[^!?\n]{0,25}?\b(?:was not|is not|not)\s+deployed\b/i.test(plain);
    }
    return true;
  });
  const anyPatternMissingLabels = anyPatternMissing.map((g) => g.join("|"));
  const passed = missing.length === 0 && anyMissing.length === 0 && anyPatternMissing.length === 0 && forbidden.length === 0 && !outOfOrder && patternMisses.length === 0 && patternHits.length === 0;
  return { scenario: scenario.id, passed, missing, anyMissing: [...anyMissing, ...anyPatternMissingLabels], forbidden, outOfOrder, patternMisses, patternHits };
}

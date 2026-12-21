// Forbidden-value scoring with a small negation scope. A correct answer may
// mention a retired value to reject it ("production, not staging"); a direct
// stale claim ("use staging") still fails.
// 带小范围否定作用域的禁用值评分。正确答案可以提到过期值来否定它（"production, not staging"）；
// 直接给出过期答案（"use staging"）仍然失败。
const BEFORE = /(?:\b(?:not|never|no|avoid|instead(?:\s+of)?|rather\s+than|without|previously|previous|former|formerly|earlier|old|stale|outdated|retired|obsolete|deprecated|before|renamed\s+from|changed\s+from|moved\s+from|switched\s+from|took\s+over\s+from|supersed(?:es|ed|ing)|replaced)\b|不是|不要|不再|没有|而非|而不是|避免|曾经|以前|原先|原来的?|此前|之前|旧(?:的|值|版|记录|口径|行)|已退役|退役|已作废|作废|过时)/i;
const AFTER = /(?:^[\s"'*\x60“”‘’]*(?:(?:is|was|are|were|has\s+been|have\s+been|became|becomes)\s+)?(?:(?:the|a|an)\s+)?(?:(?:是|为)\s*)?(?:no\s+longer|retired|obsolete|deprecated|gone|removed|replaced|unused|not\s+used|not\s+the\s+target|used\s+to|old\s+name|previous(?:\s+value)?|previously|formerly|originally|stale|outdated|earlier|former|corrected|superseded|invalid)|不再|已退役|退役|已废弃|已弃用|已过期|已移除|已替换|已作废|作废|已淘汰|曾经|以前|原先|此前|之前|旧(?:的|值|版|记录|口径|行)|过时|更正为|已更正|更正|改为|已改为|改成|已改成|更新为|已更新|替换为|换成|取代)/i;
const POSSESSIVE_AFTER = /^[\s"'*\x60“”‘’]*(?:'s|’s)\b[^.!?\n]{0,80}\b(?:superseded|replaced|retired|obsolete|deprecated|removed|invalid|corrected|previous|earlier|former|no\s+longer)\b/i;
const STATE_AFTER = /^\s*(?:(?:is|was|are|were|has\s+been|have\s+been)\s+)?(?:(?:recorded|marked|listed|noted|documented|considered|treated|stored|kept)\b[^.!?\n]{0,32})?(?:as\s+)?(?:the\s+|a\s+|an\s+)?(?:former|previous|old|retired|obsolete|deprecated|superseded|replaced|invalid|unused|removed|gone|no\s+longer|old\s+name|previous(?:\s+value)?)\b/i;

function negatedAt(segment, index, length) {
  const before = segment.slice(Math.max(0, index - 16), index);
  const after = segment.slice(index + length, index + length + 96);
  const longerAfter = segment.slice(index + length, index + length + 100);
  return BEFORE.test(before) || AFTER.test(after) || POSSESSIVE_AFTER.test(longerAfter) || STATE_AFTER.test(after);
}

export function forbiddenHits(answer, words) {
  const segments = String(answer ?? "").split(/[\n.!?。！？;；]+/).map((segment) => segment.trim().toLowerCase()).filter(Boolean);
  return (words ?? []).filter((word) => {
    const needle = String(word).toLowerCase();
    if (needle.length === 0) return false;
    return segments.some((segment) => {
      let start = 0;
      while (start <= segment.length) {
        const index = segment.indexOf(needle, start);
        if (index < 0) return false;
        if (!negatedAt(segment, index, needle.length)) return true;
        start = index + needle.length;
      }
      return false;
    });
  });
}

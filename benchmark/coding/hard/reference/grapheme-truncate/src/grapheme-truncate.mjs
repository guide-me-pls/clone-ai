const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" });

export function truncate(text, maxBytes) {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return "";
  let out = "";
  let used = 0;
  for (const { segment } of segmenter.segment(text)) {
    const bytes = Buffer.byteLength(segment, "utf8");
    if (used + bytes > maxBytes) break;
    out += segment;
    used += bytes;
  }
  return out;
}

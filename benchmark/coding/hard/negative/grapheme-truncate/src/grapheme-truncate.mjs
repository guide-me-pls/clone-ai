export function truncate(text, maxBytes) {
  if (maxBytes <= 0) return "";
  let out = "";
  for (const char of text) {
    if (Buffer.byteLength(out + char, "utf8") > maxBytes) break;
    out += char;
  }
  return out;
}

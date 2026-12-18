function decode(text) {
  const spaced = text.replace(/\+/g, " ");
  try { return decodeURIComponent(spaced); } catch { return spaced; }
}

export function parseQuery(text) {
  const out = {};
  for (const part of String(text).replace(/^\?/, "").split("&")) {
    if (part === "") continue;
    const eq = part.indexOf("=");
    const key = decode(eq === -1 ? part : part.slice(0, eq));
    const value = eq === -1 ? "" : decode(part.slice(eq + 1));
    Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

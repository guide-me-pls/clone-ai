function decode(text) {
  const spaced = text.replace(/\+/g, " ");
  try { return decodeURIComponent(spaced); } catch { return spaced; }
}

export function parseQuery(text) {
  const groups = new Map();
  const body = String(text).replace(/^\?/, "");
  for (const part of body.split("&")) {
    if (part === "") continue;
    const eq = part.indexOf("=");
    const rawKey = eq === -1 ? part : part.slice(0, eq);
    const rawValue = eq === -1 ? "" : part.slice(eq + 1);
    const key = decode(rawKey);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(decode(rawValue));
  }
  return Object.fromEntries([...groups].map(([key, values]) => [key, values.length === 1 ? values[0] : values]));
}

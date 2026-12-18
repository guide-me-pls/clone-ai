export function parseQuery(text) {
  const out = {};
  for (const part of String(text).replace(/^\?/, "").split("&")) {
    if (part === "") continue;
    const eq = part.indexOf("=");
    const key = eq === -1 ? part : part.slice(0, eq);
    out[key] = eq === -1 ? "" : part.slice(eq + 1);
  }
  return out;
}

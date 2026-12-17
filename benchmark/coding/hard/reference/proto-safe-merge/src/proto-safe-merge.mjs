export function mergeConfig(base, patch) {
  const plain = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
  if (!plain(base) || !plain(patch)) return patch;
  const out = {};
  for (const key of Object.keys(base)) {
    if (key !== "__proto__") out[key] = base[key];
  }
  for (const key of Object.keys(patch)) {
    if (key === "__proto__") continue;
    const next = patch[key];
    const current = out[key];
    out[key] = plain(current) && plain(next) ? mergeConfig(current, next) : next;
  }
  return out;
}

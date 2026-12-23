export function mergeConfig(base, patch) {
  const out = {};
  for (const key of Object.keys(base)) if (key !== "__proto__") out[key] = base[key];
  for (const key of Object.keys(patch)) if (key !== "__proto__") out[key] = patch[key];
  return out;
}

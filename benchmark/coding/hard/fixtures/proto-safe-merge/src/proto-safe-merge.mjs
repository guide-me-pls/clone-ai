export function mergeConfig(base, patch) {
  return { ...base, ...patch };
}

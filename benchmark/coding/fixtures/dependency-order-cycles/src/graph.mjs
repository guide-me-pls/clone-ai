export function buildOrder(manifest, targets) {
  return [...new Set(targets)];
}

export function mergeHits(primary, secondary, limit) {
  return [...primary, ...secondary].sort((a, b) => b.score - a.score).slice(0, limit);
}

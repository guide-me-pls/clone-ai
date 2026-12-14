export function mergeHits(primary, secondary, limit) {
  const totals = new Map();
  for (const { id, score } of [...primary, ...secondary]) totals.set(id, (totals.get(id) ?? 0) + score);
  return Array.from(totals, ([id, score]) => ({ id, score }))
    .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).slice(0, limit);
}

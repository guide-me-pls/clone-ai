export function topoOrder(nodes) {
  const ids = nodes.map((node) => node.id);
  const known = new Set(ids);
  const deps = new Map(nodes.map((node) => [node.id, [...new Set((node.deps ?? []).filter((dep) => known.has(dep)))]]));
  const remaining = new Set(ids);
  const done = new Set();
  const order = [];
  while (remaining.size > 0) {
    const ready = [...remaining].filter((id) => deps.get(id).every((dep) => done.has(dep))).sort();
    if (ready.length === 0) return null;
    const next = ready[0];
    remaining.delete(next);
    done.add(next);
    order.push(next);
  }
  return order;
}

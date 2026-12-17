export function topoOrder(nodes) {
  const ids = nodes.map((node) => node.id);
  const known = new Set(ids);
  const deps = new Map(nodes.map((node) => [node.id, [...new Set((node.deps ?? []).filter((dep) => known.has(dep)))]]));
  const ready = ids.filter((id) => deps.get(id).length === 0).sort();
  const order = [];
  const done = new Set();
  while (ready.length > 0) {
    const next = ready.shift();
    order.push(next);
    done.add(next);
    for (const id of ids) {
      if (!done.has(id) && !ready.includes(id) && deps.get(id).every((dep) => done.has(dep))) ready.push(id);
    }
  }
  return order.length === ids.length ? order : null;
}

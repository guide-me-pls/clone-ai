export function topoOrder(nodes) {
  const map = new Map(nodes.map((node) => [node.id, node.deps ?? []]));
  const out = [];
  const seen = new Set();
  const visit = (id) => {
    if (seen.has(id)) return;
    seen.add(id);
    for (const dep of map.get(id) ?? []) if (map.has(dep)) visit(dep);
    out.push(id);
  };
  for (const node of nodes) visit(node.id);
  return out;
}

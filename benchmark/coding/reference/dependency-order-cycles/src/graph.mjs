export function buildOrder(manifest, targets) {
  const output = [];
  const active = new Set();
  const done = new Set();
  function visit(name) {
    if (active.has(name)) throw new Error("cycle: " + name);
    if (done.has(name)) return;
    if (!Object.hasOwn(manifest, name)) throw new Error("unknown task: " + name);
    active.add(name);
    for (const dependency of manifest[name]) visit(dependency);
    active.delete(name);
    done.add(name);
    output.push(name);
  }
  for (const target of targets) visit(target);
  return output;
}

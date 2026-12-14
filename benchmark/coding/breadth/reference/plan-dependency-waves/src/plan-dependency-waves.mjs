export function waves(steps) {
  let pending = [...steps];
  const done = new Set();
  const result = [];
  while (pending.length > 0) {
    const ready = pending.filter(step => step.after.every(id => done.has(id)));
    if (ready.length === 0) throw new Error('unresolvable plan');
    result.push(ready.map(step => step.id));
    for (const step of ready) done.add(step.id);
    pending = pending.filter(step => !done.has(step.id));
  }
  return result;
}

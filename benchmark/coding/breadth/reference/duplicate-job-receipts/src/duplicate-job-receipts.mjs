export function applyEvents(startingBalance, events) {
  let balance = startingBalance;
  const applied = new Set();
  for (const { id, delta } of events) {
    if (applied.has(id)) continue;
    balance += delta;
    applied.add(id);
  }
  return { balance, applied: [...applied] };
}

export function runCache(operations, capacity, ttlMs) {
  const store = new Map();
  const results = [];
  for (const [kind, key, value] of operations) {
    if (kind === "set") {
      if (store.size < capacity) store.set(key, value);
    } else results.push(store.has(key) ? store.get(key) : null);
  }
  return results;
}

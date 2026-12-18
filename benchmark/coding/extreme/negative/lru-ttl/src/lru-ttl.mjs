export function runCache(operations, capacity, ttlMs) {
  const store = new Map();
  const order = [];
  const drop = (key) => {
    store.delete(key);
    const index = order.indexOf(key);
    if (index >= 0) order.splice(index, 1);
  };
  const results = [];
  for (const [kind, key, value, at] of operations) {
    if (kind === "set") {
      if (!(capacity > 0)) continue;
      for (const [k, entry] of [...store]) if (at >= entry.storedAt + ttlMs) drop(k);
      if (!store.has(key)) while (store.size >= capacity) drop(order[0]);
      store.set(key, { value, storedAt: at });
      if (!order.includes(key)) order.push(key);
      continue;
    }
    if (kind === "get") {
      const entry = store.get(key);
      if (entry === undefined || at >= entry.storedAt + ttlMs) { drop(key); results.push(null); }
      else results.push(entry.value);
    }
  }
  return results;
}

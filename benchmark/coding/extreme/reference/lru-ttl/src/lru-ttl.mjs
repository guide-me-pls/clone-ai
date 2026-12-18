export function runCache(operations, capacity, ttlMs) {
  const store = new Map();
  const order = [];
  const touch = (key) => {
    const index = order.indexOf(key);
    if (index >= 0) order.splice(index, 1);
    order.push(key);
  };
  const drop = (key) => {
    store.delete(key);
    const index = order.indexOf(key);
    if (index >= 0) order.splice(index, 1);
  };
  const purge = (at) => {
    for (const [key, entry] of [...store]) if (at >= entry.storedAt + ttlMs) drop(key);
  };
  const results = [];
  for (const operation of operations) {
    const [kind, key, value] = operation;
    const at = kind === "set" ? operation[3] : operation[2];
    if (kind === "set") {
      if (!(capacity > 0)) continue;
      purge(at);
      if (!store.has(key)) {
        while (store.size >= capacity) drop(order[0]);
      }
      store.set(key, { value, storedAt: at });
      touch(key);
      continue;
    }
    if (kind === "get") {
      const entry = store.get(key);
      if (entry === undefined || at >= entry.storedAt + ttlMs) {
        drop(key);
        results.push(null);
        continue;
      }
      touch(key);
      results.push(entry.value);
    }
  }
  return results;
}

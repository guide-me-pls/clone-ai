export function reserve(stock, requests) {
  const next = { ...stock };
  for (const { sku, quantity } of requests) {
    const available = Object.hasOwn(next, sku) ? next[sku] : 0;
    if (available < quantity) return { ok: false, stock: { ...stock } };
    if (quantity > 0) next[sku] = available - quantity;
  }
  return { ok: true, stock: next };
}

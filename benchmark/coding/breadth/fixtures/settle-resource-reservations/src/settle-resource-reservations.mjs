export function reserve(stock, requests) {
  const next = { ...stock };
  for (const { sku, quantity } of requests) {
    if ((next[sku] ?? 0) < quantity) return { ok: false, stock: next };
    next[sku] = (next[sku] ?? 0) - quantity;
  }
  return { ok: true, stock: next };
}

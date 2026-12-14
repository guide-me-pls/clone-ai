export function redirectSku(sku, aliases) {
  const seen = new Set();
  let current = sku;
  while (Object.hasOwn(aliases, current)) {
    if (seen.has(current)) throw new Error('cyclic alias');
    seen.add(current);
    current = aliases[current];
  }
  return current;
}

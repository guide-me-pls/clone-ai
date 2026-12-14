export function redirectSku(sku, aliases) {
  return Object.hasOwn(aliases, sku) ? aliases[sku] : sku;
}

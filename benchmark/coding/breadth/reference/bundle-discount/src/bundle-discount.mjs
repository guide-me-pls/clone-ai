export function quote(subtotalCents, rules) {
  const discount = rules.reduce((best, rule) => subtotalCents < rule.minimumCents ? best : Math.max(best, rule.discountCents), 0);
  const discountCents = Math.min(subtotalCents, discount);
  return { discountCents, totalCents: subtotalCents - discountCents };
}

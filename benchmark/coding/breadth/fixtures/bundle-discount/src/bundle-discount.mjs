export function quote(subtotalCents, rules) {
  const discountCents = rules.find(rule => subtotalCents >= rule.minimumCents)?.discountCents ?? 0;
  return { discountCents, totalCents: subtotalCents - discountCents };
}

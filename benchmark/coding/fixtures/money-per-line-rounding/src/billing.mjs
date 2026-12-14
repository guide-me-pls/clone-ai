export function invoiceCents(lines) {
  const subtotal = lines.reduce((sum, { unitCents, quantity, discountBps = 0 }) => (
    sum + unitCents * quantity * (10000 - discountBps)
  ), 0);
  return Math.round(subtotal / 10000);
}

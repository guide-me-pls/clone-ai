export function invoiceCents(lines) {
  return lines.reduce((sum, { unitCents, quantity, discountBps = 0 }) => {
    const line = unitCents * quantity * (10000 - discountBps);
    return sum + Math.floor((line + 5000) / 10000);
  }, 0);
}

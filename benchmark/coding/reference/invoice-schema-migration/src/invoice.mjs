export function readInvoice(record) {
  const cents = record.amountCents ?? record.cents;
  if (cents === undefined) throw new Error("missing amount");
  return { id: record.id, cents, currency: record.currency ?? "USD" };
}

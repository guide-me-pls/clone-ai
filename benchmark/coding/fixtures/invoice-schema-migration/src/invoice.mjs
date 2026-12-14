export function readInvoice(record) {
  if (record.cents === undefined) throw new Error("missing amount");
  return { id: record.id, cents: record.cents, currency: record.currency ?? "USD" };
}

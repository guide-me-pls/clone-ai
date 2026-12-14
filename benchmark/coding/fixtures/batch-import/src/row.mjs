export function normalizeRow(row) {
  if (typeof row?.key !== "string" || typeof row.amount !== "string") return undefined;
  const key = row.key.trim().toLowerCase();
  const amount = Number(row.amount.trim());
  if (key === "" || !Number.isInteger(amount) || amount < 0) return undefined;
  return { key, amount };
}

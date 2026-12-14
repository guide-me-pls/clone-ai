export function normalizeRow(row) {
  if (typeof row?.key !== "string" || typeof row.amount !== "string") return undefined;
  const key = row.key.trim().toLowerCase();
  const raw = row.amount.trim();
  const amount = Number(raw);
  if (key === "" || !/^[0-9]+$/.test(raw) || !Number.isSafeInteger(amount)) return undefined;
  return { key, amount };
}

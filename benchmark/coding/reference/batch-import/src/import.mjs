import { normalizeRow } from "./row.mjs";

export function importRows(rows) {
  const accepted = [];
  const rejected = [];
  const byKey = new Map();
  for (const [index, row] of rows.entries()) {
    const result = normalizeRow(row);
    if (result === undefined) {
      rejected.push({ index, reason: "invalid" });
    } else if (!byKey.has(result.key)) {
      byKey.set(result.key, result.amount);
      accepted.push(result);
    } else if (byKey.get(result.key) !== result.amount) {
      rejected.push({ index, reason: "conflict" });
    }
  }
  return { accepted, rejected };
}

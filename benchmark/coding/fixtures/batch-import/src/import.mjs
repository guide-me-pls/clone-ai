import { normalizeRow } from "./row.mjs";

export function importRows(rows) {
  const accepted = [];
  const rejected = [];
  for (const [index, row] of rows.entries()) {
    const result = normalizeRow(row);
    if (result === undefined) rejected.push({ index, reason: "invalid" });
    else accepted.push(result);
  }
  return { accepted, rejected };
}

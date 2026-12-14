export function average(rows) {
  return rows.length === 0 ? null : rows.reduce((sum, row) => sum + row.score, 0) / rows.length;
}

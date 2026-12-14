export function rollup(rows) {
  return rows.map(({ department, minutes }) => ({ department, minutes }));
}

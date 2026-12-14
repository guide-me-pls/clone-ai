export function rollup(rows) {
  const totals = new Map();
  for (const { department, minutes } of rows) {
    if (department !== '') totals.set(department, (totals.get(department) ?? 0) + minutes);
  }
  return Array.from(totals, ([department, minutes]) => ({ department, minutes }));
}

export function average(rows) {
  let total = 0;
  let weight = 0;
  for (const row of rows) {
    total += row.score * row.weight;
    weight += row.weight;
  }
  return weight === 0 ? null : total / weight;
}

export function bucket(values, limits) {
  const counts = Array(limits.length + 1).fill(0);
  for (const value of values) {
    const index = limits.findIndex(max => value <= max);
    counts[index < 0 ? limits.length : index]++;
  }
  return counts;
}

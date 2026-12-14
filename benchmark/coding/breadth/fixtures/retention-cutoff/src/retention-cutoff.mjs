export function pruneable(records, cutoff) {
  return records.filter(row => row.at <= cutoff).map(row => row.id);
}

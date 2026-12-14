export function pruneable(records, cutoff) {
  return records.filter(row => row.at < cutoff && !row.pinned && (row.status === 'completed' || row.status === 'failed')).map(row => row.id);
}

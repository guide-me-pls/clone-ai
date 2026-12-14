export function agreement(left, right) {
  const other = new Map(right.filter(row => row.rating != null).map(row => [row.id, row.rating]));
  const paired = left.filter(row => row.rating != null && other.has(row.id));
  const matched = paired.filter(row => row.rating === other.get(row.id)).length;
  return { matched, compared: paired.length, rate: paired.length === 0 ? null : matched / paired.length };
}

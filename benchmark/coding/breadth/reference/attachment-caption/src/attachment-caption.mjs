export function caption(value, limit) {
  const points = [...value.trim()];
  if (limit === 0) return '';
  return points.length > limit ? points.slice(0, limit - 1).join('') + '…' : points.join('');
}

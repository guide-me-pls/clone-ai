export function caption(value, limit) {
  const title = value.trim();
  if (limit === 0) return '';
  return title.length > limit ? title.slice(0, limit - 1) + '…' : title;
}

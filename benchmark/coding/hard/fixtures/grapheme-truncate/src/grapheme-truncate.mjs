export function truncate(text, maxBytes) {
  return text.slice(0, Math.max(0, maxBytes));
}

export function pageWindow(items, { offset = 0, limit } = {}) {
  return items.slice(offset, offset + (limit || items.length));
}

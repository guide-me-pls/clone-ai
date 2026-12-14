export function citations(rows) {
  const sources = new Set(rows.filter(row => row.status === 'verified').map(row => row.source));
  return Array.from(sources, (source, at) => ({ source, index: at + 1 }));
}

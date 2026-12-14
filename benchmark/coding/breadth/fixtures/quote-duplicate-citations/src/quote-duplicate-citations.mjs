export function citations(rows) {
  return rows.map(({ source }, at) => ({ source, index: at + 1 }));
}

export function project(rows, columns) {
  return rows.map(row => columns.map(key => Object.hasOwn(row, key) ? row[key] : null));
}

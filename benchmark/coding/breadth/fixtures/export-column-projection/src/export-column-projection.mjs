export function project(rows, columns) {
  return rows.map(row => columns.filter(key => row[key]).map(key => row[key]));
}

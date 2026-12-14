export function toggle(current, column) {
  return { column, direction: current.column === column && current.direction === 'asc' ? 'desc' : 'asc' };
}

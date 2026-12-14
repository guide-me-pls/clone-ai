export function domain(values) {
  return values.length === 0 ? [0, 1] : [Math.min(...values), Math.max(...values)];
}

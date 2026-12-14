export function bucket(values, limits) {
  return [...limits.map(max => values.filter(value => value < max).length), values.filter(value => value >= (limits.at(-1) ?? -Infinity)).length];
}

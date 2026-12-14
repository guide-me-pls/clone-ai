export function errors(lines, limit) {
  if (limit === 0) return [];
  return lines.filter(line => line.startsWith('ERROR ')).map(line => line.slice(6)).slice(-limit);
}

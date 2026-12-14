export function errors(lines, limit) {
  return lines.filter(line => line.startsWith('ERROR ')).map(line => line.slice(6)).slice(0, limit);
}

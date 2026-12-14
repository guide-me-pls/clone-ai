export function emitLabels(pairs) {
  return pairs.map(([key, value]) => key + "=" + value).join("\n");
}

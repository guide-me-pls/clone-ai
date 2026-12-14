export function lines(chunks) {
  return chunks.flatMap(chunk => chunk.split(/\r?\n/).filter(Boolean));
}

export function parseRecords(text) {
  const values = [];
  const errors = [];
  for (const [index, line] of text.split('\n').entries()) {
    if (!line.trim()) continue;
    try { values.push(JSON.parse(line)); } catch { errors.push(index + 1); }
  }
  return { rows: values, errors };
}

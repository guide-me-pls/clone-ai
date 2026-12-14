export function parseRecords(text) {
  const rows = [];
  const errors = [];
  for (const [index, line] of text.split('\n').entries()) {
    if (!line.trim()) continue;
    try {
      const value = JSON.parse(line);
      if (value === null || typeof value !== 'object' || Array.isArray(value)) errors.push(index + 1);
      else rows.push(value);
    } catch {
      errors.push(index + 1);
    }
  }
  return { rows, errors };
}

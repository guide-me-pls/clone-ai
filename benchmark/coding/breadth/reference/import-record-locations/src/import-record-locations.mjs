export function diagnose(lines) {
  const errors = [];
  for (const [index, line] of lines.entries()) {
    const text = line.trim();
    if (text === '' || text.startsWith('#')) continue;
    if (!text.includes('=')) errors.push({ line: index + 1, code: 'unknown_record' });
  }
  return errors;
}

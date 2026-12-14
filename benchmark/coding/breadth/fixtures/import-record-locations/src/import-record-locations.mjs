export function diagnose(lines) {
  const errors = [];
  lines.filter(line => line.trim() && !line.startsWith('#')).forEach((line, index) => {
    if (!line.includes('=')) errors.push({ line: index + 1, code: 'unknown_record' });
  });
  return errors;
}

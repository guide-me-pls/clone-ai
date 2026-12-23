export function nextRuns(expression, fromISO, count) {
  return String(expression).trim().split(/\s+/).length === 5 ? [] : null;
}

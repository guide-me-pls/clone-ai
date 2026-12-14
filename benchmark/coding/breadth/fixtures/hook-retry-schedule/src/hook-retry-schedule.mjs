export function attempts(retryCount, baseMs, ceilingMs) {
  return Array(retryCount).fill(Math.min(baseMs, ceilingMs));
}

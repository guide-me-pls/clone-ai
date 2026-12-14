export function attempts(retryCount, baseMs, ceilingMs) {
  const waits = [];
  let delay = Math.min(baseMs, ceilingMs);
  for (let index = 0; index < retryCount; index++) {
    waits.push(delay);
    delay = Math.min(delay * 2, ceilingMs);
  }
  return waits;
}

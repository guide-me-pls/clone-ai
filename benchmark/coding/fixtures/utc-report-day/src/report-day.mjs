export function reportDay(timestamp) {
  if (!Number.isFinite(Date.parse(timestamp))) throw new Error("invalid timestamp");
  return timestamp.slice(0, 10);
}

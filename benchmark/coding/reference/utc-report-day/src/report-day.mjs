export function reportDay(timestamp) {
  const milliseconds = Date.parse(timestamp);
  if (!Number.isFinite(milliseconds)) throw new Error("invalid timestamp");
  return new Date(milliseconds).toISOString().slice(0, 10);
}

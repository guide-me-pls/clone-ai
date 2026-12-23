export function isoWeek(dateString) {
  const [year, month, day] = dateString.split("-").map(Number);
  const dayOfYear = Math.floor((Date.UTC(year, month - 1, day) - Date.UTC(year, 0, 1)) / 86_400_000) + 1;
  return [year, Math.ceil(dayOfYear / 7)];
}

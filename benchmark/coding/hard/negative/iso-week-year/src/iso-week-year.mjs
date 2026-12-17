export function isoWeek(dateString) {
  const [year, month, day] = dateString.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  const weekday = date.getUTCDay();
  date.setUTCDate(date.getUTCDate() + 4 - weekday);
  const firstDay = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  return [date.getUTCFullYear(), Math.ceil(((date - firstDay) / 86_400_000 + 1) / 7)];
}

export function workingDays(days, holidays) {
  const closed = new Set(holidays);
  return days.filter(day => {
    const weekDay = new Date(day).getUTCDay();
    return weekDay !== 0 && weekDay !== 6 && !closed.has(day);
  });
}

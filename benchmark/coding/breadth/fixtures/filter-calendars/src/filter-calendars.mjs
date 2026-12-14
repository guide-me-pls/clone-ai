export function workingDays(days, holidays) {
  return days.filter(day => !holidays.includes(day));
}

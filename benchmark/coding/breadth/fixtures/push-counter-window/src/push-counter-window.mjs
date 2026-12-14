export function accept(times, limit, windowMs) {
  return times.map((time, index) => index < limit);
}

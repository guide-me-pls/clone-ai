export function accept(times, limit, windowMs) {
  const accepted = [];
  let first = 0;
  return times.map(time => {
    while (first < accepted.length && accepted[first] <= time - windowMs) first++;
    if (accepted.length - first >= limit) return false;
    accepted.push(time);
    return true;
  });
}

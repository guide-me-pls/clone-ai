export function elapsed(events, now) {
  let activeAt;
  let total = 0;
  for (const { kind, at } of events) {
    if (kind === 'start' || kind === 'resume') {
      activeAt ??= at;
    } else if ((kind === 'pause' || kind === 'stop') && activeAt !== undefined) {
      total += at - activeAt;
      activeAt = undefined;
    }
  }
  return total + (activeAt === undefined ? 0 : now - activeAt);
}

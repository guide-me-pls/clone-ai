export function elapsed(events, now) {
  const start = events.find(event => event.kind === 'start');
  if (start === undefined) return 0;
  const stop = events.find(event => event.kind === 'stop');
  return (stop?.at ?? now) - start.at;
}

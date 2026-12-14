export function counts(events) {
  const result = { verified: 0, reported: 0, failed: 0 };
  const latest = new Map(events.map(event => [event.id, event]));
  for (const event of latest.values()) {
    const group = event.state === 'failed' ? 'failed' : event.state === 'passed' && event.source === 'executor' ? 'verified' : 'reported';
    result[group]++;
  }
  return result;
}

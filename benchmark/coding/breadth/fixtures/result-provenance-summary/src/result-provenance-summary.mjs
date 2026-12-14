export function counts(events) {
  return {
    verified: events.filter(event => event.state === 'passed').length,
    reported: events.filter(event => event.state === 'reported').length,
    failed: events.filter(event => event.state === 'failed').length,
  };
}

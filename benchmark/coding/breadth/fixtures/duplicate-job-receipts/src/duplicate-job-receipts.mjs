export function applyEvents(startingBalance, events) {
  return { balance: startingBalance + events.reduce((balance, event) => balance + event.delta, 0), applied: events.map(event => event.id) };
}

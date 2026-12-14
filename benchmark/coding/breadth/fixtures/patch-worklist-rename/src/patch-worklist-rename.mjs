import { includeChange } from './change-scope.mjs';

export function summarize(events) {
  return events.map(event => event.path).filter(includeChange);
}

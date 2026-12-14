import { includeChange } from './change-scope.mjs';

export function summarize(events) {
  const paths = events.flatMap(event => event.kind === 'rename' ? [event.from, event.path] : [event.path]);
  return [...new Set(paths.filter(includeChange))];
}

import { posix } from 'node:path';

export function links(from, targets) {
  return targets.map(target => {
    if (target.startsWith('#') || /^https?:\/\//.test(target)) return target;
    const index = target.search(/[?#]/);
    const path = index < 0 ? target : target.slice(0, index);
    const suffix = index < 0 ? '' : target.slice(index);
    return posix.join(posix.dirname(from), path) + suffix;
  });
}

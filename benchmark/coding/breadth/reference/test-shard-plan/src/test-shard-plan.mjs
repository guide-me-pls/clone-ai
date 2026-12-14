export function assign(tests, count) {
  const shards = Array.from({ length: count }, () => []);
  const durations = Array(count).fill(0);
  for (const { id, ms } of tests) {
    let selected = 0;
    for (let index = 1; index < count; index++) if (durations[index] < durations[selected]) selected = index;
    shards[selected].push(id);
    durations[selected] += ms;
  }
  return shards;
}

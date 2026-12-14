export function assign(tests, count) {
  const shards = Array.from({ length: count }, () => []);
  tests.forEach((test, index) => shards[index % count].push(test.id));
  return shards;
}

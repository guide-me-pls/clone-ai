export async function choose(providers) {
  const visited = [];
  for (const { label, value } of providers) {
    visited.push(label);
    if (value !== 'error') return { value: await Promise.resolve(value), visited };
  }
  return { value: null, visited };
}

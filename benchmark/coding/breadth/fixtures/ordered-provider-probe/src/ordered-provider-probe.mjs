export async function choose(providers) {
  const visited = [];
  for (const { label, value } of providers) {
    visited.push(label);
    const result = await Promise.resolve(value);
    if (result === 'error') break;
    if (result) return { value: result, visited };
  }
  return { value: null, visited };
}

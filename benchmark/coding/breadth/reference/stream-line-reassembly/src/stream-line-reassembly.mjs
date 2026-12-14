export function lines(chunks) {
  const text = chunks.join('');
  if (text === '') return [];
  const result = text.split(/\r?\n/);
  if (text.endsWith('\n')) result.pop();
  return result;
}

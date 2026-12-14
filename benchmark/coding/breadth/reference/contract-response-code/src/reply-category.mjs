export function category(status) {
  if (status >= 200 && status <= 299) return 'ok';
  if (status === 409) return 'conflict';
  if (status >= 400 && status <= 499) return 'invalid';
  return 'retry';
}

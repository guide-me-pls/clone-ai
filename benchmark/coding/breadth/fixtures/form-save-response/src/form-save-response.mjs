export function present(response) {
  if (response === null) return { state: 'idle', canRetry: false, message: '' };
  return { state: 'saved', canRetry: false, message: response.message ?? 'Saved' };
}

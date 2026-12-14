export function present(response) {
  if (response === null) return { state: 'idle', canRetry: false, message: '' };
  if (response.ok) return { state: 'saved', canRetry: false, message: response.message ?? 'Saved' };
  return { state: 'error', canRetry: response.retryable === true, message: response.message ?? 'Save failed' };
}

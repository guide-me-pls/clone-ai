export function view(response) {
  return { category: response.status === 200 ? 'ok' : 'retry', message: response.message };
}

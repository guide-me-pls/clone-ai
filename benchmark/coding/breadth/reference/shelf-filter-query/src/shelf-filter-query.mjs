export function view(search) {
  const params = new URLSearchParams(search);
  return { team: params.get('team') || 'all', tags: [...new Set(params.getAll('tag').filter(Boolean))], archived: params.get('archived') === '1' };
}

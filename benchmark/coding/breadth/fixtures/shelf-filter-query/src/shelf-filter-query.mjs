export function view(search) {
  const params = new URLSearchParams(search);
  return { team: params.get('team') || 'all', tags: params.get('tag') ? [params.get('tag')] : [], archived: params.get('archived') === '1' };
}

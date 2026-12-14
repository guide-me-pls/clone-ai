export function releaseNotes(groups) {
  const items = groups.flatMap(group => group.items);
  return items.length === 0 ? '' : items.map(item => `- ${item}`).join('\n') + '\n';
}

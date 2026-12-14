export function releaseNotes(groups) {
  const blocks = groups.filter(group => group.items.length > 0)
    .map(({ title, items }) => `## ${title}\n\n${items.map(item => `- ${item}`).join('\n')}`);
  return blocks.length === 0 ? '' : blocks.join('\n\n') + '\n';
}

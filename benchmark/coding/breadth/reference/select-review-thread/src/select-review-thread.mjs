export function select(tasks, conversation) {
  return tasks.findLast(task => task.conversation === conversation && task.status === 'open')?.id ?? null;
}

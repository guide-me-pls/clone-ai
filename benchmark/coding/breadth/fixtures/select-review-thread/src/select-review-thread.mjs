export function select(tasks, conversation) {
  return tasks.find(task => task.conversation === conversation && task.status === 'open')?.id ?? null;
}

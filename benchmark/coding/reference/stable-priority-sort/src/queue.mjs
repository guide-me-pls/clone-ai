const priorityRank = new Map([["urgent", 0], ["normal", 1], ["low", 2]]);

export function sortJobs(jobs) {
  return [...jobs].sort((left, right) => (priorityRank.get(left.priority) ?? 3) - (priorityRank.get(right.priority) ?? 3));
}

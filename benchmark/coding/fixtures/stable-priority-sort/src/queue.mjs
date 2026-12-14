export function sortJobs(jobs) {
  return [...jobs].sort((left, right) => left.id.localeCompare(right.id));
}

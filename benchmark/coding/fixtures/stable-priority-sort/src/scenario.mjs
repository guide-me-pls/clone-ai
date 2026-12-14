import { sortJobs } from "./queue.mjs";

export function inspectJobOrder(jobs) {
  const ordered = sortJobs(jobs);
  return { ordered, originalOrder: jobs.map((job) => job.id), copied: ordered !== jobs, sameObjects: ordered.every((job) => jobs.includes(job)) };
}

export function cancel(jobs, id, actor) {
  let changed = false;
  const next = jobs.map(job => {
    if (job.id !== id) return job;
    changed = true;
    return { ...job, status: 'cancelled' };
  });
  return { changed, jobs: next };
}

export function report(run) {
  if (run.cancelled) return { status: 'cancelled', output: run.output, retryable: false };
  if (run.timedOut) return { status: 'timeout', output: run.output, retryable: true };
  return { status: run.exitCode === 0 ? 'passed' : 'failed', output: run.output, retryable: run.exitCode !== 0 };
}

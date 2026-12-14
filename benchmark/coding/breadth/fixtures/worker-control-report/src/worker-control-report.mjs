export function report(run) {
  return { status: run.exitCode === 0 ? 'passed' : 'failed', output: run.output, retryable: run.exitCode !== 0 };
}

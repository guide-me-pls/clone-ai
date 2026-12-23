(async () => {
  const display = document.getElementById('stopwatch-display');
  const start = document.getElementById('start-stopwatch');
  const stop = document.getElementById('stop-stopwatch');
  const reset = document.getElementById('reset-stopwatch');
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  try {
    __bench.check('controls', 'format', () => display && start && stop && reset && display.textContent.trim() === '00:00' || 'missing stopwatch controls');
    await __bench.checkAsync('start-counts', 'accuracy', async () => {
      start.click();
      await wait(1250);
      return /^\d{2}:\d{2}$/.test(display.textContent.trim()) && display.textContent.trim() !== '00:00' || `start gave ${display.textContent}`;
    });
    let stopped = '';
    await __bench.checkAsync('stop-freezes', 'accuracy', async () => {
      stop.click();
      stopped = display.textContent.trim();
      await wait(1100);
      return display.textContent.trim() === stopped || `moved while stopped ${stopped} -> ${display.textContent}`;
    });
    __bench.check('reset-zero', 'accuracy', () => {
      reset.click();
      return display.textContent.trim() === '00:00' || `reset gave ${display.textContent}`;
    });
    await __bench.checkAsync('resume-after-stop', 'accuracy', async () => {
      start.click();
      await wait(1250);
      const resumed = display.textContent.trim();
      stop.click();
      return resumed !== '00:00' || 'resume did not count';
    });
  } finally {
    __bench.finish();
  }
})();

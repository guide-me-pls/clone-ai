(() => {
  const chart = document.getElementById('chart');
  const toggle = document.getElementById('toggle-data');
  const total = document.getElementById('chart-total');
  const bars = () => [...document.querySelectorAll('#chart rect.bar')];
  const values = () => bars().map((bar) => Number(bar.getAttribute('data-value')));
  const heights = () => bars().map((bar) => Number(bar.getAttribute('height')));
  const ratio = (left, right) => right === 0 ? 0 : left / right;
  __bench.check('initial-bars', 'format', () => chart && bars().length === 3 && values().join(',') === '12,30,18' && total.textContent.trim() === 'Total: 60' || `chart bars wrong ${values()}`);
  __bench.check('accessible-labels', 'relevance', () => bars().every((bar) => (bar.getAttribute('aria-label') ?? '').length > 0 || bar.querySelector('title')?.textContent.trim().length > 0) || 'bar lacks accessible label');
  __bench.check('proportional-heights', 'accuracy', () => {
    const [h12, h30, h18] = heights();
    return h12 > 0 && Math.abs(ratio(h30, h12) - 2.5) < 0.15 && Math.abs(ratio(h18, h12) - 1.5) < 0.15 || `heights ${heights()}`;
  });
  __bench.check('toggle-q2', 'accuracy', () => {
    toggle.click();
    const [h24, h15, h30] = heights();
    return values().join(',') === '24,15,30' && total.textContent.trim() === 'Total: 69' && h15 > 0 && Math.abs(ratio(h30, h15) - 2) < 0.15 || `Q2 wrong ${values()} ${total.textContent}`;
  });
  __bench.check('toggle-back', 'accuracy', () => {
    toggle.click();
    return values().join(',') === '12,30,18' && total.textContent.trim() === 'Total: 60' || `toggle back wrong ${values()}`;
  });
  __bench.finish();
})();

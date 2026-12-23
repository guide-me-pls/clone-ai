(async () => {

window.__mockFetchSearch = (q) => new Promise((resolve) => {
  const delay = q === 'a' ? 600 : q === 'ab' ? 250 : q === 'abc' ? 120 : 120;
  const rows = q === 'a' ? [{id:'r1', label:'Alpha result'}] : (q === 'ab' || q === 'abc') ? [{id:'r2', label:'Beta match'}] : q === 'final' ? [{id:'r3', label:'Final match'}] : [];
  setTimeout(() => resolve(rows), delay);
});

const input = document.getElementById('search-input');
const status = document.getElementById('search-status');
const items = () => [...document.querySelectorAll('#results-list li')].map((li) => li.dataset.id + ':' + li.textContent.trim());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const type = (v) => { input.value = v; input.dispatchEvent(new Event('input', { bubbles: true })); };
await __bench.checkAsync('immediate-searching-status', 'accuracy', async () => {
  type('a');
  return status.textContent.trim() === 'Searching...' || 'expected Searching... immediately, got ' + status.textContent;
});
await __bench.checkAsync('debounce-skips-bursts', 'accuracy', async () => {
  await sleep(40); type('ab'); await sleep(40); type('abc');
  await sleep(60);
  return items().length === 0 || 'rendered before debounce window: ' + items();
});
await __bench.checkAsync('stale-response-ignored', 'accuracy', async () => {
  await sleep(800);
  return items().length === 1 && items()[0].startsWith('r2:') && status.textContent.trim() === 'Results for: abc' || 'stale result overwrote newer: ' + items() + ' / ' + status.textContent;
});
await __bench.checkAsync('empty-cancels-pending', 'accuracy', async () => {
  type('final');
  await sleep(40);
  type('');
  await sleep(350);
  return items().length === 0 && status.textContent.trim() === 'Idle' || 'empty input did not cancel pending search';
});
await __bench.checkAsync('latest-query-wins', 'accuracy', async () => {
  type('a');
  await sleep(170);
  type('final');
  await sleep(800);
  return items().join(',') === 'r3:Final match' && status.textContent.trim() === 'Results for: final' || 'slow first query won: ' + items();
});

await __bench.checkAsync('trim-and-clear-after-render', 'accuracy', async () => {
  type('  final  ');
  await sleep(350);
  const rendered = items().join(',') === 'r3:Final match' && status.textContent.trim() === 'Results for: final';
  type('');
  const immediateClear = items().length === 0 && status.textContent.trim() === 'Idle';
  await sleep(200);
  return rendered && immediateClear && items().length === 0 || 'trim or clear-after-render failed: ' + items() + ' / ' + status.textContent;
});
__bench.finish();
})();

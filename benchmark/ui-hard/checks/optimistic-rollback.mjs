(async () => {
const pending = [];
window.__mockSaveLike = (id, val) => new Promise((resolve) => pending.push({ id, val, resolve }));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const b1 = document.querySelector('.like-btn[data-id="p1"]');
const b2 = document.querySelector('.like-btn[data-id="p2"]');
const st = document.getElementById('sync-status');
const num = (b) => Number((b.textContent.match(/\d+/) || ['-1'])[0]);
await __bench.checkAsync('optimistic-immediate-then-sync', 'accuracy', async () => {
  b1.click();
  const optimistic = b1.getAttribute('aria-pressed') === 'true' && num(b1) === 1 && pending.length === 1;
  pending[0].resolve({ ok: true });
  await sleep(20);
  return optimistic && st.textContent.trim() === 'Synced' && num(b1) === 1 || 'optimistic immediate update failed: ' + b1.textContent + ' pending=' + pending.length;
});
await __bench.checkAsync('failure-rolls-back-only-failed-button', 'accuracy', async () => {
  b1.click();
  b2.click();
  const p1Req = pending.filter((p) => p.id === 'p1').slice(-1)[0];
  const p2Req = pending.filter((p) => p.id === 'p2').slice(-1)[0];
  const beforeResolve = num(b1) === 2 && num(b2) === 1;
  if (!p1Req || !p2Req) return 'mock calls missing: ' + JSON.stringify(pending.map((x) => [x.id, x.val]));
  p2Req.resolve({ ok: false });
  await sleep(20);
  const b2Reverted = num(b2) === 0 && b2.getAttribute('aria-pressed') === 'false' && /reverted/i.test(st.textContent);
  p1Req.resolve({ ok: true });
  await sleep(20);
  return beforeResolve && b2Reverted && num(b1) === 2 || 'rollback isolation failed: b1=' + b1.textContent + ' b2=' + b2.textContent;
});
await __bench.checkAsync('stale-failure-does-not-clobber-newer-same-button', 'accuracy', async () => {
  const baseCount = num(b1);
  b1.click();
  b1.click();
  const endText = b1.textContent;
  const p1Calls = pending.filter((p) => p.id === 'p1').slice(-2);
  const first = p1Calls[0], second = p1Calls[1];
  if (!first || !second) return 'same-button mock calls missing';
  first.resolve({ ok: false });
  await sleep(20);
  const kept = b1.textContent === endText && num(b1) === baseCount + 2;
  second.resolve({ ok: true });
  await sleep(20);
  return kept || 'stale same-button failure clobbered newer state: ' + b1.textContent + ' expected ' + (baseCount + 2);
});
__bench.finish();
})();

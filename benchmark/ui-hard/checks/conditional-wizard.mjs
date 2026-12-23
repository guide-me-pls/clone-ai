(async () => {

function openWizardFrame() {
  return new Promise((resolve, reject) => {
    const iframe = document.createElement('iframe');
    iframe.style.display = 'none';
    iframe.src = '/?__frame=' + Math.random();
    const t = setTimeout(() => reject(new Error('iframe timeout')), 3000);
    iframe.onload = () => { clearTimeout(t); setTimeout(() => resolve(iframe.contentDocument), 30); };
    document.body.appendChild(iframe);
  });
}
const vis = (el) => {
  if (!el || el.hidden) return false;
  for (let n = el; n && n.nodeType === 1; n = n.parentElement) { const s = getComputedStyle(n); if (s.display === 'none' || s.visibility === 'hidden') return false; }
  return true;
};

const $ = (id) => document.getElementById(id);
const pane = (n) => document.querySelector('.step-pane[data-step="' + n + '"]');
__bench.check('main-personal-branch', 'accuracy', () => {
  const startOk = __bench.isVisible(pane(1)) && !__bench.isVisible(pane(2)) && $('step-indicator').textContent.trim() === 'Step 1 of 3';
  $('next-1').click();
  const blocked1 = __bench.isVisible(pane(1)) && $('step-error').textContent.trim().length > 0;
  document.querySelector('input[value="personal"]').click();
  $('next-1').click();
  const on2 = __bench.isVisible(pane(2)) && !__bench.isVisible(pane(1)) && $('step-indicator').textContent.trim() === 'Step 2 of 3' && !__bench.isVisible($('business-fields')) && __bench.isVisible($('personal-fields'));
  $('full-name').value = ''; $('country').value = 'CN';
  $('next-2').click();
  const blocked2 = __bench.isVisible(pane(2)) && $('step-error').textContent.trim().length > 0;
  $('full-name').value = 'Lin';
  $('next-2').click();
  const countryBlocked = __bench.isVisible(pane(2)) || __bench.isVisible(pane(3));
  return startOk && blocked1 && on2 && blocked2 || 'personal branch failed';
});
await __bench.checkAsync('personal-summary-and-submit', 'accuracy', async () => {
  if (!__bench.isVisible($('country')) && pane(3).hidden) {
    // navigate again if blocked earlier
    if (__bench.isVisible(pane(1))) { document.querySelector('input[value="personal"]').click(); $('next-1').click(); }
    $('full-name').value = 'Lin'; $('country').value = 'CN'; $('next-2').click();
  }
  const ok = __bench.isVisible(pane(3)) && $('summary-text').textContent.includes('Lin') && $('summary-text').textContent.includes('CN');
  $('finish').click();
  return ok && $('wizard-done').textContent.trim() === 'Submitted' || 'personal submit failed';
});
await __bench.checkAsync('business-branch-taxid-and-back', 'accuracy', async () => {
  const d = await openWizardFrame();
  const q = (id) => d.getElementById(id);
  d.querySelector('input[value="business"]').click();
  q('next-1').click();
  const step2Ok = vis(q('business-fields')) && !vis(q('personal-fields'));
  q('company-name').value = 'Acme'; q('tax-id').value = '123'; q('country').value = 'UK';
  q('next-2').click();
  const shortTaxBlocked = q('business-fields') && !q('summary-text').textContent.includes('Acme') && q('step-error').textContent.trim().length > 0;
  q('tax-id').value = '123456';
  q('next-2').click();
  const summary = q('summary-text').textContent.trim();
  const okSummary = vis(d.querySelector('.step-pane[data-step="3"]')) && summary === 'business: Acme (UK)';
  // verify back from a fresh frame preserves radio
  const d2 = await openWizardFrame();
  d2.querySelector('input[value="business"]').click();
  d2.getElementById('next-1').click();
  d2.getElementById('back-2').click();
  const backOk = vis(d2.querySelector('.step-pane[data-step="1"]')) && d2.querySelector('input[value="business"]').checked;
  return step2Ok && shortTaxBlocked && okSummary && backOk || 'business branch failed: ' + summary;
});

__bench.finish();
})();

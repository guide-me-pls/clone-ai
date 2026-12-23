(async () => {


const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const live = document.getElementById('live-status');
const alertBox = document.getElementById('error-alert');
const email = document.getElementById('email-field');
__bench.check('live-roles', 'format', () => live?.getAttribute('aria-live') === 'polite' && live.getAttribute('role') === 'status' && alertBox?.getAttribute('aria-live') === 'assertive' && alertBox.getAttribute('role') === 'alert' || 'missing live roles');
await __bench.checkAsync('repeated-saves-each-announce', 'accuracy', async () => {
  let mutations = 0;
  const obs = new MutationObserver(() => { mutations += 1; });
  obs.observe(live, { childList: true, characterData: true, subtree: true });
  document.getElementById('save-btn').click();
  await sleep(60);
  const firstText = live.textContent.trim();
  document.getElementById('save-btn').click();
  await sleep(80);
  const secondText = live.textContent.trim();
  obs.disconnect();
  return firstText === 'Saved changes' && secondText === 'Saved changes' && mutations >= 3 || 'mutations=' + mutations + ' first=' + firstText;
});
__bench.check('validation-sets-assertive-error-and-aria-invalid', 'accuracy', () => {
  email.value = 'not-an-email';
  document.getElementById('validate-btn').click();
  const bad = alertBox.textContent.trim() === 'Invalid email' && email.getAttribute('aria-invalid') === 'true';
  email.value = 'a@b.co';
  document.getElementById('validate-btn').click();
  return bad && alertBox.textContent.trim() === '' && email.getAttribute('aria-invalid') === 'false' || 'validation live region failed';
});

__bench.check('validation-isolated-from-status-and-trims', 'accuracy', () => {
  live.textContent = 'Saved changes';
  email.value = '  a@b.co  ';
  document.getElementById('validate-btn').click();
  const validTrimmed = email.getAttribute('aria-invalid') === 'false' && alertBox.textContent.trim() === '';
  email.value = 'bad';
  document.getElementById('validate-btn').click();
  return validTrimmed && alertBox.textContent.trim() === 'Invalid email' && live.textContent.trim() === 'Saved changes' || 'validation leaked into polite live-status or failed trim';
});
__bench.finish();
})();

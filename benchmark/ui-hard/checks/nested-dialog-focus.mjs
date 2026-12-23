(async () => {


const $ = (id) => document.getElementById(id);
const press = (key, shiftKey = false) => { const ev = new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true }); (document.activeElement || document).dispatchEvent(ev); };
__bench.check('initially-closed', 'accuracy', () => !__bench.isVisible($('settings-dialog')) && !__bench.isVisible($('advanced-dialog')) || 'dialogs must start hidden');
__bench.check('open-settings-focus', 'accuracy', () => {
  $('open-settings').click();
  return __bench.isVisible($('settings-dialog')) && !__bench.isVisible($('advanced-dialog')) && document.activeElement === $('settings-name') || 'settings did not open with focus on settings-name';
});
__bench.check('settings-focus-trap', 'accuracy', () => {
  $('close-settings').focus();
  press('Tab');
  const wrapped = document.activeElement === $('settings-name');
  press('Tab', true);
  const back = document.activeElement === $('close-settings');
  return wrapped && back || 'settings trap failed, active=' + document.activeElement?.id;
});
__bench.check('open-nested-advanced', 'accuracy', () => {
  $('open-advanced').click();
  return __bench.isVisible($('advanced-dialog')) && __bench.isVisible($('settings-dialog')) && document.activeElement === $('advanced-key') || 'advanced dialog did not open with focus';
});
__bench.check('advanced-trap-excludes-parent', 'accuracy', () => {
  const seq = [];
  for (let i = 0; i < 5; i++) { seq.push(document.activeElement?.id); press('Tab'); }
  press('Tab', true);
  const ok = seq.slice(0, 4).every((id) => id === 'advanced-key' || id === 'close-advanced') && (document.activeElement === $('advanced-key') || document.activeElement === $('close-advanced'));
  return ok || 'tab escaped advanced dialog: ' + seq.join(',') + ' -> ' + document.activeElement?.id;
});
__bench.check('escape-closes-only-top', 'accuracy', () => {
  press('Escape');
  return !__bench.isVisible($('advanced-dialog')) && __bench.isVisible($('settings-dialog')) && document.activeElement === $('open-advanced') || 'first escape failed: active=' + document.activeElement?.id;
});
__bench.check('second-escape-restores', 'accuracy', () => {
  press('Escape');
  return !__bench.isVisible($('settings-dialog')) && document.activeElement === $('open-settings') || 'second escape failed: active=' + document.activeElement?.id;
});
__bench.check('backdrop-close-restores', 'accuracy', () => {
  $('open-settings').click();
  $('open-advanced').click();
  $('settings-backdrop').click();
  const bothStillOpen = __bench.isVisible($('settings-dialog')) && __bench.isVisible($('advanced-dialog'));
  $('close-advanced').click();
  const closedA = !__bench.isVisible($('advanced-dialog')) && document.activeElement === $('open-advanced');
  $('settings-backdrop').click();
  return bothStillOpen && closedA && !__bench.isVisible($('settings-dialog')) && document.activeElement === $('open-settings') || 'close/backdrop focus restoration failed';
});

__bench.finish();
})();

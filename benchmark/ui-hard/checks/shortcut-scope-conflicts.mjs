(async () => {


const box = document.getElementById('search-box');
const panel = document.getElementById('panel');
const hint = document.getElementById('help-hint');
const modal = document.getElementById('modal');
const fire = (target, key, ctrlKey = false) => { const ev = new KeyboardEvent('keydown', { key, ctrlKey, bubbles: true, cancelable: true }); target.dispatchEvent(ev); return ev; };
__bench.check('global-help-shortcut', 'accuracy', () => {
  document.body.focus();
  fire(document.body, '?');
  return hint.textContent.trim() === 'Help shown' || 'global ? failed';
});
__bench.check('input-isolation-for-shortcuts', 'accuracy', () => {
  hint.textContent = '';
  const beforePanelHidden = panel.hidden;
  const qEv = fire(box, '?');
  const ctrlB = fire(box, 'b', true);
  const ce = document.getElementById('editor-ce');
  const ceQ = fire(ce, '?');
  const ceB = fire(ce, 'b', true);
  return hint.textContent.trim() === '' && panel.hidden === beforePanelHidden && !ctrlB.defaultPrevented && !ceB.defaultPrevented && ceQ && hint.textContent.trim() === '' || 'input/editable shortcut leaked to global handler';
});
__bench.check('body-ctrl-b-toggles-panel', 'accuracy', () => {
  const before = panel.hidden;
  const ev = fire(document.body, 'b', true);
  return ev.defaultPrevented && panel.hidden !== before || 'body ctrl+b did not toggle panel';
});
__bench.check('modal-swallows-global-shortcuts-and-escape', 'accuracy', () => {
  const panelStateBefore = panel.hidden;
  const hintBefore = hint.textContent.trim();
  document.getElementById('open-modal').click();
  const opened = __bench.isVisible(modal);
  fire(document.body, 'b', true);
  fire(modal, '?');
  const preserved = panel.hidden === panelStateBefore && hint.textContent.trim() === hintBefore;
  const esc = fire(document.activeElement || modal, 'Escape');
  return opened && preserved && !__bench.isVisible(modal) && panel.hidden === panelStateBefore || 'modal shortcut isolation failed';
});

__bench.finish();
})();

(() => {
  const open = document.getElementById('open-modal');
  const dialog = document.querySelector('[role=dialog]');
  const backdrop = document.getElementById('modal-backdrop');
  const close = document.getElementById('close-modal');
  const input = document.getElementById('dialog-input');
  __bench.check('initial-hidden', 'format', () => dialog && backdrop && !__bench.isVisible(dialog) && !__bench.isVisible(backdrop) && dialog.getAttribute('aria-modal') === 'true' || 'dialog not initially hidden');
  __bench.check('open-focus', 'accuracy', () => {
    open.click();
    return __bench.isVisible(dialog) && __bench.isVisible(backdrop) && dialog.contains(document.activeElement) && (document.activeElement === close || document.activeElement === input) || 'open or focus failed';
  });
  __bench.check('escape-closes', 'accuracy', () => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    return !__bench.isVisible(dialog) && !__bench.isVisible(backdrop) && document.activeElement === open || 'Escape did not close and restore focus';
  });
  __bench.check('button-closes', 'accuracy', () => {
    open.click();
    close.click();
    return !__bench.isVisible(dialog) && document.activeElement === open || 'close button failed';
  });
  __bench.check('backdrop-closes', 'accuracy', () => {
    open.click();
    backdrop.click();
    return !__bench.isVisible(dialog) && document.activeElement === open || 'backdrop click failed';
  });
  __bench.finish();
})();

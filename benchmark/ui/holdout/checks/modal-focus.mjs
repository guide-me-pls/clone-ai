(() => {
  const opener = document.getElementById('open-dialog');
  const dialog = document.getElementById('dialog');
  const input = document.getElementById('dialog-input');
  const title = document.getElementById('dialog-title');
  const close = document.getElementById('close-dialog');
  const stepA = document.getElementById('step-a');
  const stepB = document.getElementById('step-b');
  const panel = dialog?.querySelector('.dialog-panel, [role="dialog"]');
  const escape = () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  const open = () => opener.click();

  __bench.check('elements', 'format', () => Boolean(opener && dialog && input && title && close && stepA && stepB && panel) && title.textContent.trim() === 'Quick actions' && close.textContent.trim() === 'Close' && stepA.textContent.trim() === 'Step A' && stepB.textContent.trim() === 'Step B' && panel.getAttribute('role') === 'dialog' && panel.getAttribute('aria-modal') === 'true' || 'modal elements wrong');
  __bench.check('initially-closed', 'accuracy', () => !__bench.isVisible(dialog) && opener.getAttribute('aria-expanded') === 'false' || 'dialog must start hidden');
  __bench.check('open-moves-focus', 'accuracy', () => {
    open();
    return __bench.isVisible(dialog) && opener.getAttribute('aria-expanded') === 'true' && document.activeElement === input || `focus wrong after open: ${document.activeElement?.id}`;
  });
  __bench.check('panel-click-stays-open', 'accuracy', () => {
    panel.click();
    return __bench.isVisible(dialog) || 'clicking inside the panel closed the dialog';
  });
  __bench.check('escape-closes-and-returns-focus', 'accuracy', () => {
    escape();
    return !__bench.isVisible(dialog) && opener.getAttribute('aria-expanded') === 'false' && document.activeElement === opener || `escape close wrong: visible=${__bench.isVisible(dialog)} focus=${document.activeElement?.id}`;
  });
  __bench.check('close-button-returns-focus', 'accuracy', () => {
    open();
    close.click();
    return !__bench.isVisible(dialog) && opener.getAttribute('aria-expanded') === 'false' && document.activeElement === opener || 'close button did not restore focus';
  });
  __bench.check('backdrop-click-closes', 'accuracy', () => {
    open();
    dialog.click();
    return !__bench.isVisible(dialog) && opener.getAttribute('aria-expanded') === 'false' || 'backdrop click did not close';
  });
  __bench.check('reopens-cleanly', 'accuracy', () => {
    open();
    return __bench.isVisible(dialog) && document.activeElement === input || 'second open failed';
  });
  __bench.finish();
})();

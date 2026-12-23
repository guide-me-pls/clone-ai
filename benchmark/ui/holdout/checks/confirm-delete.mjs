(() => {
  const list = document.getElementById('task-list');
  const dialog = document.getElementById('confirm-dialog');
  const message = document.getElementById('confirm-message');
  const cancel = document.getElementById('confirm-cancel');
  const confirm = document.getElementById('confirm-delete');
  const toast = document.getElementById('toast');
  const empty = document.getElementById('empty-state');
  const items = () => [...(list?.querySelectorAll('li') ?? [])].filter(__bench.isVisible);
  const names = () => items().map((item) => item.textContent.replace(/Delete$/, '').trim());
  const openFor = (name) => {
    const item = items().find((entry) => entry.textContent.includes(name));
    if (!item) throw new Error(`task ${name} not found`);
    item.querySelector('.delete-task').click();
  };
  const escape = () => document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));

  __bench.check('elements', 'format', () => Boolean(list && dialog && message && cancel && confirm && toast && empty) && cancel.textContent.trim() === 'Cancel' && confirm.textContent.trim() === 'Delete' || 'confirm-delete controls missing');
  __bench.check('initial-state', 'accuracy', () => names().join('|') === 'Pay rent|Buy milk|Call mom' && !__bench.isVisible(dialog) && !__bench.isVisible(toast) && !__bench.isVisible(empty) || `initial wrong ${names()}`);
  __bench.check('opens-with-task-name', 'accuracy', () => {
    openFor('Buy milk');
    return __bench.isVisible(dialog) && message.textContent.trim() === 'Delete "Buy milk"?' || `dialog message wrong: ${message.textContent}`;
  });
  __bench.check('cancel-keeps-task', 'accuracy', () => {
    cancel.click();
    return !__bench.isVisible(dialog) && names().join('|') === 'Pay rent|Buy milk|Call mom' || 'cancel deleted or did not close';
  });
  __bench.check('escape-keeps-task', 'accuracy', () => {
    openFor('Call mom');
    const opened = __bench.isVisible(dialog) && message.textContent.trim() === 'Delete "Call mom"?';
    escape();
    return opened && !__bench.isVisible(dialog) && names().join('|') === 'Pay rent|Buy milk|Call mom' || 'escape wrong';
  });
  __bench.check('confirm-deletes-and-toasts', 'accuracy', () => {
    openFor('Pay rent');
    confirm.click();
    return !__bench.isVisible(dialog) && names().join('|') === 'Buy milk|Call mom' && __bench.isVisible(toast) && toast.textContent.trim() === 'Deleted Pay rent' || `delete wrong: ${names()} toast=${toast.textContent}`;
  });
  __bench.check('second-delete-uses-new-task', 'accuracy', () => {
    openFor('Buy milk');
    const shown = message.textContent.trim() === 'Delete "Buy milk"?';
    confirm.click();
    return shown && names().join('|') === 'Call mom' && toast.textContent.trim() === 'Deleted Buy milk' || `second delete wrong: ${names()} ${toast.textContent}`;
  });
  __bench.check('empty-state-after-last', 'accuracy', () => {
    openFor('Call mom');
    confirm.click();
    return items().length === 0 && __bench.isVisible(empty) && empty.textContent.trim() === 'No tasks left' && toast.textContent.trim() === 'Deleted Call mom' || `empty state wrong: ${items().length} emptyVisible=${__bench.isVisible(empty)}`;
  });
  __bench.finish();
})();

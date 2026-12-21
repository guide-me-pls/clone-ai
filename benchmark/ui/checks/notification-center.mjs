(() => {
  const input = document.getElementById('notify-text');
  const notify = document.getElementById('notify');
  const clear = document.getElementById('clear-toasts');
  const list = document.getElementById('toasts');
  const empty = document.getElementById('toast-empty');
  const toasts = () => [...list.querySelectorAll('.toast')];
  const add = (text) => { input.value = text; notify.click(); };
  __bench.check('initial-empty', 'accuracy', () => __bench.isVisible(empty) && empty.textContent.trim() === 'No notifications' && toasts().length === 0 || 'initial notification state wrong');
  __bench.check('blank-default', 'accuracy', () => {
    add('');
    return toasts().length === 1 && toasts()[0].textContent.includes('Empty notification') && !__bench.isVisible(empty) || 'blank notification fallback failed';
  });
  __bench.check('max-three', 'accuracy', () => {
    clear.click();
    add('Build finished');
    add('Test passed');
    add('Deploy ready');
    add('Fourth');
    const text = toasts().map((toast) => toast.textContent).join('|');
    return toasts().length === 3 && !text.includes('Build finished') && text.includes('Test passed') && text.includes('Deploy ready') && text.includes('Fourth') || `max three wrong: ${text}`;
  });
  __bench.check('dismiss-one', 'accuracy', () => {
    toasts()[0].querySelector('.dismiss').click();
    return toasts().length === 2 || 'dismiss failed';
  });
  __bench.check('clear-all', 'accuracy', () => {
    clear.click();
    return toasts().length === 0 && __bench.isVisible(empty) || 'clear all failed';
  });
  __bench.finish();
})();

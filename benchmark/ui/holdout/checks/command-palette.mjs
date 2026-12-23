(() => {
  const openButton = document.getElementById('open-palette');
  const palette = document.getElementById('palette');
  const input = document.getElementById('palette-input');
  const list = document.getElementById('palette-list');
  const last = document.getElementById('last-command');
  const commands = ['New file', 'Open file', 'Toggle theme', 'Sign out'];
  const items = () => [...(list?.querySelectorAll('li') ?? [])].filter(__bench.isVisible);
  const labels = () => items().map((item) => item.textContent.trim());
  const active = () => items().find((item) => item.classList.contains('active'));
  const activeText = () => active()?.textContent.trim();
  const key = (name) => input.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));
  const type = (value) => { input.value = value; input.dispatchEvent(new Event('input', { bubbles: true })); };
  const open = () => openButton.click();

  __bench.check('elements', 'format', () => Boolean(openButton && palette && input && list && last) || 'missing command palette controls');
  __bench.check('initially-closed', 'accuracy', () => !__bench.isVisible(palette) && openButton.getAttribute('aria-expanded') === 'false' || 'palette must start closed');
  __bench.check('open-focuses-input', 'accuracy', () => {
    open();
    return __bench.isVisible(palette) && openButton.getAttribute('aria-expanded') === 'true' && input.value === '' && document.activeElement === input && labels().join(',') === commands.join(',') && activeText() === 'New file' && active()?.getAttribute('aria-selected') === 'true' || `open wrong: visible=${__bench.isVisible(palette)} active=${activeText()}`;
  });
  __bench.check('filters-case-insensitively', 'accuracy', () => {
    type('fi');
    return labels().join(',') === 'New file,Open file' && activeText() === 'New file' && active()?.getAttribute('aria-selected') === 'true' || `filter gave ${labels()}`;
  });
  __bench.check('arrow-navigation-wraps', 'accuracy', () => {
    type('');
    key('ArrowUp');
    const wrapped = activeText() === 'Sign out';
    key('ArrowDown');
    const back = activeText() === 'New file';
    key('ArrowDown');
    key('ArrowDown');
    const second = activeText() === 'Toggle theme';
    return wrapped && back && second || `arrow wrong ${wrapped} ${back} ${second}`;
  });
  __bench.check('enter-runs-and-closes', 'accuracy', () => {
    type('');
    key('ArrowDown');
    key('Enter');
    return last.textContent.trim() === 'Open file' && !__bench.isVisible(palette) && openButton.getAttribute('aria-expanded') === 'false' || `enter gave ${last.textContent}`;
  });
  __bench.check('click-runs-and-closes', 'accuracy', () => {
    open();
    const target = items().find((item) => item.textContent.trim() === 'Toggle theme');
    if (!target) return 'Toggle theme item not visible';
    target.click();
    return last.textContent.trim() === 'Toggle theme' && !__bench.isVisible(palette) || 'click did not run';
  });
  __bench.check('escape-closes-without-running', 'accuracy', () => {
    open();
    key('ArrowDown');
    key('Escape');
    return !__bench.isVisible(palette) && last.textContent.trim() === 'Toggle theme' && openButton.getAttribute('aria-expanded') === 'false' || 'escape wrong';
  });
  __bench.check('reopen-resets-filter', 'accuracy', () => {
    open();
    type('zzz');
    const none = items().length === 0;
    key('Escape');
    open();
    return none && input.value === '' && labels().length === 4 && activeText() === 'New file' || `reopen wrong ${input.value} ${labels()}`;
  });
  __bench.finish();
})();

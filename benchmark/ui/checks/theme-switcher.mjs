(() => {
  const toggle = document.getElementById('theme-toggle');
  const sample = document.getElementById('theme-sample');
  const root = document.documentElement;
  const bodyStyle = () => getComputedStyle(document.body);
  const rootValue = (name) => getComputedStyle(root).getPropertyValue(name).trim().toLowerCase();
  const normalizeHex = (value) => value === '#fff' ? '#ffffff' : value;
  __bench.check('elements', 'format', () => toggle && sample?.textContent.trim() === 'Theme preview' || 'missing theme controls');
  __bench.check('light-default', 'accuracy', () => root.dataset.theme !== 'dark' && toggle.getAttribute('aria-pressed') === 'false' && toggle.textContent.trim() === 'Dark mode' && normalizeHex(rootValue('--bg')) === '#ffffff' && normalizeHex(rootValue('--fg')) === '#111111' && bodyStyle().backgroundColor === 'rgb(255, 255, 255)' || `wrong light default ${rootValue('--bg')} ${bodyStyle().backgroundColor}`);
  __bench.check('toggle-dark', 'accuracy', () => {
    toggle.click();
    return root.dataset.theme === 'dark' && toggle.getAttribute('aria-pressed') === 'true' && toggle.textContent.trim() === 'Light mode' && localStorage.getItem('theme') === 'dark' && normalizeHex(rootValue('--bg')) === '#111111' && normalizeHex(rootValue('--fg')) === '#f5f5f5' && bodyStyle().backgroundColor === 'rgb(17, 17, 17)' && bodyStyle().color === 'rgb(245, 245, 245)' || `dark toggle failed ${rootValue('--bg')} ${bodyStyle().backgroundColor}`;
  });
  __bench.check('toggle-light', 'accuracy', () => {
    toggle.click();
    return root.dataset.theme === 'light' && toggle.getAttribute('aria-pressed') === 'false' && toggle.textContent.trim() === 'Dark mode' && localStorage.getItem('theme') === 'light' && normalizeHex(rootValue('--bg')) === '#ffffff' || 'light toggle failed';
  });
  __bench.finish();
})();

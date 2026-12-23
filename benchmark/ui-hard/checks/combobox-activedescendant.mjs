(async () => {


const input = document.getElementById('combo-input');
const box = document.getElementById('country-listbox');
const opts = () => [...document.querySelectorAll('#country-listbox [role="option"]')];
const active = () => opts().filter((o) => o.getAttribute('aria-selected') === 'true');
const key = (k) => input.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
const type = (v) => { input.value = v; input.dispatchEvent(new Event('input', { bubbles: true })); };
__bench.check('aria-attributes', 'format', () => input?.getAttribute('role') === 'combobox' && input.getAttribute('aria-controls') === 'country-listbox' && box?.getAttribute('role') === 'listbox' && input.getAttribute('aria-expanded') === 'false' || 'bad combobox aria');
__bench.check('type-filters-and-highlights', 'accuracy', () => {
  type('ch');
  const labels = opts().map((o) => o.textContent.trim());
  return labels.join(',') === 'Chile,China' && input.getAttribute('aria-expanded') === 'true' && active().length === 1 && active()[0].textContent.trim() === 'Chile' && input.getAttribute('aria-activedescendant') === active()[0].id || 'filter/highlight failed: ' + labels;
});
__bench.check('arrow-moves-activedescendant', 'accuracy', () => {
  input.focus();
  key('ArrowDown');
  const down = active()[0]?.textContent.trim() === 'China' && input.getAttribute('aria-activedescendant') === active()[0].id && document.activeElement === input;
  key('ArrowDown');
  const clamped = active()[0]?.textContent.trim() === 'China';
  return down && clamped || 'arrow navigation failed';
});
__bench.check('enter-selects-and-closes', 'accuracy', () => {
  key('Enter');
  return input.value === 'China' && input.getAttribute('aria-expanded') === 'false' && !__bench.isVisible(box) && document.getElementById('combo-result').textContent.trim() === 'Chosen: China' || 'enter selection failed';
});
__bench.check('escape-closes-keeps-value', 'accuracy', () => {
  type('fin');
  const opened = input.getAttribute('aria-expanded') === 'true';
  key('Escape');
  const escOk = opened && input.getAttribute('aria-expanded') === 'false' && input.value === 'fin' && !__bench.isVisible(box);
  type('');
  const clearedOpen = input.getAttribute('aria-expanded') === 'true' && opts().length === 6 && active()[0]?.textContent.trim() === 'Canada';
  return escOk && clearedOpen || 'escape or empty-clear failed';
});

__bench.finish();
})();

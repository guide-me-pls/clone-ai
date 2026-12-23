(async () => {


const list = document.getElementById('fruit-list');
const opts = [...document.querySelectorAll('#fruit-list [role="option"]')];
const out = document.getElementById('selected-fruit');
const key = (el, k) => el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
const vals = () => opts.filter((o) => o.getAttribute('aria-selected') === 'true').map((o) => o.dataset.value);
__bench.check('structure', 'format', () => list?.getAttribute('role') === 'listbox' && opts.length === 5 && opts.map((o) => o.dataset.value).join(',') === 'alpha,beta,gamma,delta,epsilon' && opts.map((o) => o.textContent.trim()).join(',') === 'Apple,Banana,Cherry,Date,Elderberry' || 'listbox options wrong');
__bench.check('initial-roving', 'accuracy', () => vals().join(',') === 'alpha' && opts[0].tabIndex === 0 && opts.slice(1).every((o) => o.tabIndex === -1) && opts[0].classList.contains('selected') && out?.textContent.trim() === 'Apple' || 'initial state wrong');
__bench.check('arrow-moves-focus-not-selection', 'accuracy', () => {
  opts[0].focus();
  key(opts[0], 'ArrowDown');
  const moved = document.activeElement === opts[1] && opts[1].tabIndex === 0 && opts[0].tabIndex === -1;
  const kept = vals().join(',') === 'alpha';
  return (moved && kept) || 'arrow moved selection or failed roving tabindex';
});
__bench.check('wrap-home-end-enter', 'accuracy', () => {
  opts[0].focus();
  key(opts[0], 'ArrowUp');
  const wrappedTop = document.activeElement === opts[4] && opts[4].tabIndex === 0;
  key(opts[4], 'End');
  key(opts[4], 'ArrowDown');
  const wrappedBottom = document.activeElement === opts[0];
  key(opts[0], 'End');
  const ended = document.activeElement === opts[4];
  key(opts[4], 'Home');
  const homed = document.activeElement === opts[0];
  key(opts[0], 'ArrowDown');
  key(opts[1], 'ArrowDown');
  key(opts[2], 'ArrowDown');
  key(opts[3], 'Enter');
  return wrappedTop && wrappedBottom && ended && homed && vals().join(',') === 'delta' && out.textContent.trim() === 'Date' || 'wrap/home/end/enter failed ' + JSON.stringify({wrappedTop, wrappedBottom, ended, homed, vals: vals(), out: out.textContent});
});
__bench.check('typeahead-letter', 'accuracy', () => {
  opts[3].focus();
  key(opts[3], 'e');
  return document.activeElement === opts[4] && vals().join(',') === 'delta' || 'typeahead e failed';
});

__bench.check('end-arrow-enter-sequence', 'accuracy', () => {
  key(document.activeElement, 'Home');
  key(document.activeElement, 'ArrowDown'); // beta
  key(document.activeElement, 'End'); // epsilon
  key(document.activeElement, 'ArrowUp'); // delta
  key(document.activeElement, 'Enter');
  return list.hasAttribute('aria-activedescendant') === false && vals().join(',') === 'delta' && document.activeElement === opts[3] && out.textContent.trim() === 'Date' || 'sequence end/arrowup/enter failed: ' + vals();
});
__bench.finish();
})();

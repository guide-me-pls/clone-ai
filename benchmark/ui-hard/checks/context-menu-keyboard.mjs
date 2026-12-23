(async () => {


const target = document.getElementById('ctx-target');
const menu = document.getElementById('ctx-menu');
const out = document.getElementById('ctx-action');
const items = [...menu.querySelectorAll('[role="menuitem"]')];
const active = () => items.filter((i) => i.classList.contains('active') || i.getAttribute('aria-selected') === 'true');
const key = (k) => (document.activeElement || menu).dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
__bench.check('structure', 'format', () => menu?.getAttribute('role') === 'menu' && items.length === 4 && items.map((i) => i.textContent.trim()).join(',') === 'Cut,Copy,Paste,Delete' || 'bad menu structure');
__bench.check('contextmenu-prevents-default-and-focuses-first', 'accuracy', () => {
  const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
  target.dispatchEvent(ev);
  return ev.defaultPrevented && __bench.isVisible(menu) && document.activeElement === items[0] && active().length === 1 || 'context menu did not open/focus properly, active=' + document.activeElement?.tagName;
});
__bench.check('arrow-wrap-and-home-end', 'accuracy', () => {
  key('ArrowUp');
  const wrapTop = document.activeElement === items[3];
  key('ArrowDown');
  const wrapBottom = document.activeElement === items[0];
  key('End');
  const ended = document.activeElement === items[3];
  key('Home');
  const homed = document.activeElement === items[0];
  key('ArrowDown');
  const second = document.activeElement === items[1];
  return wrapTop && wrapBottom && ended && homed && second || 'menu arrow wrap/home/end failed';
});
__bench.check('enter-runs-and-escape-restores', 'accuracy', () => {
  key('Enter');
  const ran = out.textContent.trim() === 'Copy' && !__bench.isVisible(menu) && document.activeElement === target;
  const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
  target.dispatchEvent(ev);
  key('ArrowDown');
  key('Escape');
  return ran && !__bench.isVisible(menu) && out.textContent.trim() === 'Copy' && document.activeElement === target || 'enter/escape failed';
});

__bench.finish();
})();

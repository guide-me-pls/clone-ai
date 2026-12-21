(() => {
  const toggle = document.getElementById('menu-toggle');
  const nav = document.getElementById('nav-links');
  __bench.check('toggle-visible-mobile', 'accuracy', () => __bench.isVisible(toggle) || 'menu toggle hidden below 600px');
  __bench.check('nav-hidden-initially', 'accuracy', () => !__bench.isVisible(nav) || 'mobile nav visible initially');
  __bench.check('toggle-opens', 'accuracy', () => {
    toggle.click();
    return __bench.isVisible(nav) && toggle.getAttribute('aria-expanded') === 'true' || 'toggle did not open nav';
  });
  __bench.check('toggle-closes', 'accuracy', () => {
    toggle.click();
    return !__bench.isVisible(nav) && toggle.getAttribute('aria-expanded') === 'false' || 'toggle did not close nav';
  });
  __bench.finish();
})();

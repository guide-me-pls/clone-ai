(() => {
  const toggle = document.getElementById('menu-toggle');
  const nav = document.getElementById('nav-links');
  const links = [...(nav?.querySelectorAll('a') ?? [])];
  const brand = [...document.querySelectorAll('a')].find((link) => link.textContent.trim() === 'Acme');
  __bench.check('brand-and-links', 'relevance', () => brand && ['Home', 'Pricing', 'Contact'].every((label) => links.some((link) => link.textContent.trim() === label)) || 'missing brand or links');
  __bench.check('toggle-hidden-desktop', 'accuracy', () => toggle && !__bench.isVisible(toggle) || 'menu toggle visible on desktop');
  __bench.check('links-visible-desktop', 'accuracy', () => nav && __bench.isVisible(nav) && links.every((link) => __bench.isVisible(link)) || 'nav hidden on desktop');
  __bench.check('links-horizontal', 'accuracy', () => {
    const rects = links.map((link) => link.getBoundingClientRect());
    return rects.length === 3 && rects.every((rect) => rect.width > 0 && rect.height > 0) && Math.max(...rects.map((rect) => rect.top)) - Math.min(...rects.map((rect) => rect.top)) <= 3 && rects[0].left < rects[1].left && rects[1].left < rects[2].left || 'links are not in one horizontal row';
  });
  __bench.check('initial-expanded-false', 'format', () => toggle?.getAttribute('aria-expanded') === 'false' || 'aria-expanded is not false');
  __bench.finish();
})();

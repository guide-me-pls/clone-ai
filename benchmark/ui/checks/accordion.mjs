(() => {
  const triggers = [...document.querySelectorAll('.accordion-trigger')];
  const panels = [...document.querySelectorAll('.accordion-panel')];
  const titles = ['Shipping', 'Returns', 'Warranty'];
  const texts = ['Ships in 2 days', '30-day returns', '2-year warranty'];
  __bench.check('items', 'format', () => triggers.length === 3 && panels.length === 3 && titles.every((title, index) => triggers[index]?.textContent.trim() === title) && texts.every((text, index) => panels[index]?.textContent.trim() === text) || 'accordion items wrong');
  __bench.check('initial-shipping-only', 'accuracy', () => __bench.isVisible(panels[0]) && !__bench.isVisible(panels[1]) && !__bench.isVisible(panels[2]) && triggers[0]?.getAttribute('aria-expanded') === 'true' && triggers[1]?.getAttribute('aria-expanded') === 'false' && triggers[2]?.getAttribute('aria-expanded') === 'false' || 'initial accordion wrong');
  __bench.check('switch-to-returns', 'accuracy', () => {
    triggers[1].click();
    return !__bench.isVisible(panels[0]) && __bench.isVisible(panels[1]) && !__bench.isVisible(panels[2]) && triggers[0].getAttribute('aria-expanded') === 'false' && triggers[1].getAttribute('aria-expanded') === 'true' || 'switch to Returns failed';
  });
  __bench.check('close-open-item', 'accuracy', () => {
    triggers[1].click();
    return panels.every((panel) => !__bench.isVisible(panel)) && triggers.every((trigger) => trigger.getAttribute('aria-expanded') === 'false') || 'clicking open item did not close';
  });
  __bench.check('open-warranty', 'accuracy', () => {
    triggers[2].click();
    return __bench.isVisible(panels[2]) && !__bench.isVisible(panels[0]) && !__bench.isVisible(panels[1]) && triggers[2].getAttribute('aria-expanded') === 'true' || 'open Warranty failed';
  });
  __bench.finish();
})();

(() => {
  const tabs = ['a', 'b', 'c'].map((name) => document.getElementById(`tab-${name}`));
  const panels = ['a', 'b', 'c'].map((name) => document.getElementById(`panel-${name}`));
  const labels = ['Alpha', 'Beta', 'Gamma'];
  const contents = ['Alpha content', 'Beta content', 'Gamma content'];
  const onlyPanel = (index) => panels.every((panel, current) => __bench.isVisible(panel) === (current === index));
  const selected = (index) => tabs.every((tab, current) => tab.getAttribute('aria-selected') === (current === index ? 'true' : 'false') && tab.tabIndex === (current === index ? 0 : -1));
  const press = (tab, key) => tab.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));

  __bench.check('structure', 'format', () => Boolean(document.querySelector('[role="tablist"]')) && tabs.every((tab, index) => tab && tab.getAttribute('role') === 'tab' && tab.textContent.trim() === labels[index] && tab.getAttribute('aria-controls') === `panel-${'abc'[index]}`) && panels.every((panel, index) => panel && panel.getAttribute('role') === 'tabpanel' && panel.textContent.trim() === contents[index] && panel.getAttribute('aria-labelledby') === `tab-${'abc'[index]}`) || 'tab widget structure wrong');
  __bench.check('initial-selection', 'accuracy', () => selected(0) && onlyPanel(0) || 'initial tab state wrong');
  __bench.check('click-selects', 'accuracy', () => {
    tabs[1].click();
    return selected(1) && onlyPanel(1) || 'click selection wrong';
  });
  __bench.check('arrow-right-moves-and-focuses', 'accuracy', () => {
    tabs[1].focus();
    press(tabs[1], 'ArrowRight');
    return selected(2) && onlyPanel(2) && document.activeElement === tabs[2] || `arrow right wrong: active=${document.activeElement?.id}`;
  });
  __bench.check('arrow-right-wraps', 'accuracy', () => {
    press(tabs[2], 'ArrowRight');
    return selected(0) && onlyPanel(0) && document.activeElement === tabs[0] || 'arrow right wrap wrong';
  });
  __bench.check('arrow-left-wraps', 'accuracy', () => {
    press(tabs[0], 'ArrowLeft');
    return selected(2) && onlyPanel(2) && document.activeElement === tabs[2] || 'arrow left wrap wrong';
  });
  __bench.check('home-and-end', 'accuracy', () => {
    press(tabs[2], 'Home');
    const first = selected(0) && onlyPanel(0) && document.activeElement === tabs[0];
    press(tabs[0], 'End');
    const last = selected(2) && onlyPanel(2) && document.activeElement === tabs[2];
    return first && last || `home/end wrong first=${first} last=${last}`;
  });
  __bench.finish();
})();

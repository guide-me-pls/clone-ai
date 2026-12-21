(() => {
  const tabs = [...document.querySelectorAll('[role=tab]')];
  const panelIds = ['panel-overview', 'panel-details', 'panel-settings'];
  const panels = panelIds.map((id) => document.getElementById(id));
  const labels = ['Overview', 'Details', 'Settings'];
  __bench.check('three-tabs', 'format', () => tabs.length === 3 || `found ${tabs.length} tabs`);
  __bench.check('tab-labels', 'relevance', () => labels.every((label) => tabs.some((tab) => tab.textContent.trim() === label)) || 'missing tab label');
  __bench.check('tab-controls', 'format', () => tabs.every((tab, index) => tab.getAttribute('aria-controls') === panelIds[index]) || 'aria-controls mismatch');
  __bench.check('panel-ids', 'format', () => panels.every((panel) => panel !== null && panel.getAttribute('role') === 'tabpanel') || 'missing tabpanel');
  __bench.check('initial-state', 'accuracy', () => __bench.isVisible(panels[0]) && !__bench.isVisible(panels[1]) && !__bench.isVisible(panels[2]) && tabs[0]?.getAttribute('aria-selected') === 'true' && tabs[1]?.getAttribute('aria-selected') === 'false' || 'wrong initial tab state');
  __bench.check('click-details', 'accuracy', () => {
    tabs[1].click();
    return __bench.isVisible(panels[1]) && !__bench.isVisible(panels[0]) && tabs[1].getAttribute('aria-selected') === 'true' || 'click did not show Details';
  });
  __bench.check('arrow-right-wrap', 'accuracy', () => {
    tabs[1].focus();
    tabs[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    return __bench.isVisible(panels[2]) && document.activeElement === tabs[2] && tabs[2].getAttribute('aria-selected') === 'true' || 'ArrowRight failed';
  });
  __bench.check('arrow-left-wrap', 'accuracy', () => {
    tabs[0].focus();
    tabs[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    return __bench.isVisible(panels[2]) && document.activeElement === tabs[2] || 'ArrowLeft wrap failed';
  });
  __bench.finish();
})();

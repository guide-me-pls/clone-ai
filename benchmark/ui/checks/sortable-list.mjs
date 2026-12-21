(() => {
  const names = ['Alpha', 'Bravo', 'Charlie', 'Delta'];
  const items = () => [...document.querySelectorAll('.sort-item')];
  const order = () => items().map((item) => names.find((name) => item.textContent.includes(name)));
  const itemFor = (name) => items().find((item) => item.textContent.includes(name));
  const boundaryDisabled = (button) => button && (button.disabled || !__bench.isVisible(button));
  __bench.check('initial-order', 'accuracy', () => order().join(',') === 'Alpha,Bravo,Charlie,Delta' || `initial order ${order()}`);
  __bench.check('initial-boundaries', 'format', () => {
    const all = items();
    return boundaryDisabled(all[0]?.querySelector('.move-up')) && boundaryDisabled(all[3]?.querySelector('.move-down')) || 'boundary buttons not disabled';
  });
  __bench.check('move-bravo-up', 'accuracy', () => {
    itemFor('Bravo').querySelector('.move-up').click();
    const all = items();
    return order().join(',') === 'Bravo,Alpha,Charlie,Delta' && boundaryDisabled(all[0].querySelector('.move-up')) || `move up gave ${order()}`;
  });
  __bench.check('move-alpha-down', 'accuracy', () => {
    itemFor('Alpha').querySelector('.move-down').click();
    return order().join(',') === 'Bravo,Charlie,Alpha,Delta' || `move down gave ${order()}`;
  });
  __bench.check('move-delta-up', 'accuracy', () => {
    itemFor('Delta').querySelector('.move-up').click();
    const all = items();
    return order().join(',') === 'Bravo,Charlie,Delta,Alpha' && boundaryDisabled(all[3].querySelector('.move-down')) || `last move gave ${order()}`;
  });
  __bench.finish();
})();

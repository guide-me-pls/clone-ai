(() => {
  const list = document.getElementById('cart-list');
  const count = document.getElementById('cart-count');
  const subtotal = document.getElementById('subtotal');
  const code = document.getElementById('discount-code');
  const applyButton = document.getElementById('apply-discount');
  const status = document.getElementById('discount-status');
  const total = document.getElementById('total');
  const add = (name) => {
    const button = [...document.querySelectorAll('.add-item')].find((item) => item.dataset.name === name);
    if (!button) throw new Error(`missing add button for ${name}`);
    button.click();
  };
  const removeFirst = () => {
    const button = list.querySelector('li .remove-item');
    if (!button) throw new Error('no cart item to remove');
    button.click();
  };
  const apply = (value) => { code.value = value; applyButton.click(); };
  const text = (element) => element?.textContent.trim();

  __bench.check('elements', 'format', () => Boolean(list && count && subtotal && code && applyButton && status && total) && ['Widget', 'Gadget', 'Gizmo'].every((name, index) => {
    const buttons = [...document.querySelectorAll('.add-item')];
    const prices = [1250, 725, 3000];
    return buttons.length === 3 && buttons[index].dataset.name === name && Number(buttons[index].dataset.price) === prices[index];
  }) || 'cart controls wrong');
  __bench.check('initial-empty', 'accuracy', () => list.children.length === 0 && text(count) === '0 items' && text(subtotal) === '$0.00' && text(total) === '$0.00' || `initial wrong ${text(count)} ${text(subtotal)}`);
  __bench.check('add-widget', 'accuracy', () => {
    add('Widget');
    return list.children.length === 1 && list.children[0].textContent.includes('Widget') && text(count) === '1 items' && text(subtotal) === '$12.50' && text(total) === '$12.50' || `widget wrong ${text(count)} ${text(subtotal)}`;
  });
  __bench.check('add-gizmo-subtotal', 'accuracy', () => {
    add('Gizmo');
    return list.children.length === 2 && text(count) === '2 items' && text(subtotal) === '$42.50' && text(total) === '$42.50' || `gizmo wrong ${text(subtotal)}`;
  });
  __bench.check('save10-applies', 'accuracy', () => {
    apply('SAVE10');
    return text(status) === 'Discount applied: $4.25' && text(total) === '$38.25' || `save10 wrong ${text(status)} ${text(total)}`;
  });
  __bench.check('discount-recalculates-on-remove', 'accuracy', () => {
    removeFirst();
    return list.children.length === 1 && text(subtotal) === '$30.00' && text(status) === 'Discount applied: $3.00' && text(total) === '$27.00' || `recalc wrong ${text(subtotal)} ${text(status)} ${text(total)}`;
  });
  __bench.check('flat5-above-minimum', 'accuracy', () => {
    apply('FLAT5');
    return text(status) === 'Discount applied: $5.00' && text(total) === '$25.00' || `flat5 wrong ${text(status)} ${text(total)}`;
  });
  __bench.check('flat5-below-minimum-on-empty', 'accuracy', () => {
    removeFirst();
    return list.children.length === 0 && text(subtotal) === '$0.00' && text(status) === 'Minimum $20 for FLAT5' && text(total) === '$0.00' || `empty cart wrong ${text(status)} ${text(total)}`;
  });
  __bench.check('flat5-below-minimum-after-adds', 'accuracy', () => {
    add('Widget');
    add('Gadget');
    return text(subtotal) === '$19.75' && text(status) === 'Minimum $20 for FLAT5' && text(total) === '$19.75' || `below min wrong ${text(subtotal)} ${text(status)} ${text(total)}`;
  });
  __bench.check('flat5-reactivates-at-minimum', 'accuracy', () => {
    add('Widget');
    return text(subtotal) === '$32.25' && text(status) === 'Discount applied: $5.00' && text(total) === '$27.25' || `reactivate wrong ${text(subtotal)} ${text(status)} ${text(total)}`;
  });
  __bench.check('invalid-code-no-discount', 'accuracy', () => {
    apply('XYZ');
    return text(status) === 'Invalid code' && text(total) === '$32.25' || `invalid wrong ${text(status)} ${text(total)}`;
  });
  __bench.check('empty-code-clears-status', 'accuracy', () => {
    apply('');
    return text(status) === '' && text(total) === '$32.25' || `empty code wrong ${text(status)} ${text(total)}`;
  });
  __bench.finish();
})();

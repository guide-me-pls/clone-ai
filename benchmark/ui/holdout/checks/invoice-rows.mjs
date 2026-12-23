(() => {
  const lines = document.getElementById('lines');
  const subtotal = document.getElementById('subtotal');
  const tax = document.getElementById('tax');
  const total = document.getElementById('total');
  const add = document.getElementById('add-row');
  const rows = () => [...(lines?.querySelectorAll('tr') ?? [])];
  const set = (row, selector, value) => {
    const input = row.querySelector(selector);
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const text = (el) => el?.textContent.trim();

  __bench.check('elements', 'format', () => Boolean(lines && subtotal && tax && total && add) && add.textContent.trim() === 'Add row' && rows().length === 1 && rows()[0].querySelector('.remove-row')?.textContent.trim() === 'Remove' || 'invoice elements wrong');
  __bench.check('initial-zero', 'accuracy', () => rows()[0].querySelector('.remove-row').disabled === true && text(subtotal) === '$0.00' && text(tax) === '$0.00' && text(total) === '$0.00' || 'initial invoice wrong');
  __bench.check('first-row-math', 'accuracy', () => {
    set(rows()[0], '.qty', '2');
    set(rows()[0], '.price', '10.50');
    return text(subtotal) === '$21.00' && text(tax) === '$1.73' && text(total) === '$22.73' || `first row wrong: ${text(subtotal)} ${text(tax)} ${text(total)}`;
  });
  __bench.check('second-row-sum-and-tax', 'accuracy', () => {
    add.click();
    const second = rows()[1];
    if (!second) return 'add row did not append';
    set(second, '.qty', '3');
    set(second, '.price', '1.25');
    return rows().length === 2 && rows().every((row) => row.querySelector('.remove-row').disabled === false) && text(subtotal) === '$24.75' && text(tax) === '$2.04' && text(total) === '$26.79' || `second row wrong: ${text(subtotal)} ${text(tax)} ${text(total)}`;
  });
  __bench.check('empty-quantity-counts-zero', 'accuracy', () => {
    set(rows()[0], '.qty', '');
    return text(subtotal) === '$3.75' && text(tax) === '$0.31' && text(total) === '$4.06' || `empty qty wrong: ${text(subtotal)} ${text(tax)} ${text(total)}`;
  });
  __bench.check('remove-row-recalculates', 'accuracy', () => {
    rows()[0].querySelector('.remove-row').click();
    const remaining = rows();
    return remaining.length === 1 && remaining[0].querySelector('.remove-row').disabled === true && text(subtotal) === '$3.75' && text(tax) === '$0.31' && text(total) === '$4.06' || `remove wrong: ${text(subtotal)} rows=${remaining.length}`;
  });
  __bench.check('small-amount-rounding', 'accuracy', () => {
    set(rows()[0], '.qty', '10');
    set(rows()[0], '.price', '0.01');
    return text(subtotal) === '$0.10' && text(tax) === '$0.01' && text(total) === '$0.11' || `rounding wrong: ${text(subtotal)} ${text(tax)} ${text(total)}`;
  });
  __bench.check('cleared-price-zeroes-totals', 'accuracy', () => {
    set(rows()[0], '.price', '');
    return text(subtotal) === '$0.00' && text(tax) === '$0.00' && text(total) === '$0.00' || `cleared wrong: ${text(subtotal)} ${text(tax)} ${text(total)}`;
  });
  __bench.finish();
})();

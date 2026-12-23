(() => {
  const notebook = document.querySelector('[data-product=notebook]');
  const pen = document.querySelector('[data-product=pen]');
  const items = document.getElementById('cart-items');
  const empty = document.getElementById('cart-empty');
  const subtotal = document.getElementById('subtotal');
  const tax = document.getElementById('tax');
  const total = document.getElementById('total');
  const rows = () => [...items.querySelectorAll('li')];
  __bench.check('initial-empty', 'accuracy', () => notebook && pen && __bench.isVisible(empty) && empty.textContent.trim() === 'Cart is empty' && rows().length === 0 && subtotal.textContent.trim() === '$0.00' && tax.textContent.trim() === '$0.00' && total.textContent.trim() === '$0.00' || 'initial cart wrong');
  __bench.check('add-notebook', 'accuracy', () => {
    notebook.click();
    return rows().length === 1 && rows()[0].textContent.includes('Notebook') && !__bench.isVisible(empty) && subtotal.textContent.trim() === '$12.50' && tax.textContent.trim() === '$1.25' && total.textContent.trim() === '$13.75' || 'first add failed';
  });
  __bench.check('increment-notebook', 'accuracy', () => {
    notebook.click();
    return rows().length === 1 && /2/.test(rows()[0].textContent) && subtotal.textContent.trim() === '$25.00' && tax.textContent.trim() === '$2.50' && total.textContent.trim() === '$27.50' || 'increment failed';
  });
  __bench.check('add-pen', 'accuracy', () => {
    pen.click();
    return rows().length === 2 && subtotal.textContent.trim() === '$33.00' && tax.textContent.trim() === '$3.30' && total.textContent.trim() === '$36.30' || 'pen add failed';
  });
  __bench.check('remove-pen', 'accuracy', () => {
    const penRow = rows().find((row) => row.textContent.includes('Pen'));
    penRow?.querySelector('.remove')?.click();
    const stored = localStorage.getItem('cart') ?? '';
    return rows().length === 1 && total.textContent.trim() === '$27.50' && stored.includes('notebook') && stored.includes('2') || `remove failed: ${stored}`;
  });
  __bench.finish();
})();

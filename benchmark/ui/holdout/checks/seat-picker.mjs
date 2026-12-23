(() => {
  const all = [...document.querySelectorAll('.seat')];
  const seat = (id) => all.find((item) => item.dataset.seat === id);
  const count = document.getElementById('seat-count');
  const total = document.getElementById('seat-total');
  const message = document.getElementById('seat-message');
  const selected = () => all.filter((item) => item.classList.contains('selected')).map((item) => item.dataset.seat).join(',');
  const selectedSorted = () => selected().split(',').filter(Boolean).sort().join(',');
  const expected = ['A1', 'A2', 'A3', 'A4', 'B1', 'B2', 'B3', 'B4', 'C1', 'C2', 'C3', 'C4'];

  __bench.check('elements', 'format', () => all.length === 12 && expected.every((id, index) => all[index].dataset.seat === id) && all.every((item) => item.tagName === 'BUTTON') && Boolean(count && total && message) || `seats wrong: ${all.map((item) => item.dataset.seat).join(',')}`);
  __bench.check('sold-seats-disabled', 'accuracy', () => seat('B2').disabled === true && seat('B2').classList.contains('sold') && seat('C4').disabled === true && seat('C4').classList.contains('sold') && seat('A1').disabled === false || 'sold seats wrong');
  __bench.check('initial-state', 'accuracy', () => selected() === '' && count.textContent.trim() === '0 selected' && total.textContent.trim() === '$0' || `initial wrong ${count.textContent} ${total.textContent}`);
  __bench.check('select-and-deselect', 'accuracy', () => {
    seat('A1').click();
    const picked = seat('A1').classList.contains('selected') && seat('A1').getAttribute('aria-pressed') === 'true' && count.textContent.trim() === '1 selected' && total.textContent.trim() === '$12';
    seat('A1').click();
    const cleared = !seat('A1').classList.contains('selected') && seat('A1').getAttribute('aria-pressed') === 'false' && count.textContent.trim() === '0 selected' && total.textContent.trim() === '$0';
    return picked && cleared || `toggle failed picked=${picked} cleared=${cleared}`;
  });
  __bench.check('maximum-three-seats', 'accuracy', () => {
    seat('A1').click();
    seat('B1').click();
    seat('C1').click();
    const three = selected() === 'A1,B1,C1' && count.textContent.trim() === '3 selected' && total.textContent.trim() === '$36';
    seat('A2').click();
    const capped = selected() === 'A1,B1,C1' && !seat('A2').classList.contains('selected') && message.textContent.trim() === 'Maximum 3 seats';
    return three && capped || `limit failed three=${three} capped=${capped} msg=${message.textContent}`;
  });
  __bench.check('sold-seat-ignored', 'accuracy', () => {
    seat('B2').click();
    seat('C4').click();
    return selected() === 'A1,B1,C1' || `sold seat selected: ${selected()}`;
  });
  __bench.check('deselect-then-select-another', 'accuracy', () => {
    seat('B1').click();
    const two = selected() === 'A1,C1' && count.textContent.trim() === '2 selected' && total.textContent.trim() === '$24';
    seat('A2').click();
    const three = selectedSorted() === 'A1,A2,C1' && count.textContent.trim() === '3 selected' && total.textContent.trim() === '$36' && seat('A2').getAttribute('aria-pressed') === 'true';
    return two && three || `replace failed two=${two} three=${three} selected=${selected()}`;
  });
  __bench.finish();
})();

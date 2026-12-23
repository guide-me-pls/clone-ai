(() => {
  const query = document.getElementById('query');
  const count = document.getElementById('match-count');
  const list = document.getElementById('results');
  const all = ['Alpha beta alpha', 'Beta gamma', 'Gamma (a.b) delta', 'a+b literal', 'Alphabet'];
  const visible = () => [...(list?.querySelectorAll('li') ?? [])].filter(__bench.isVisible);
  const texts = () => visible().map((item) => item.textContent);
  const marks = () => visible().flatMap((item) => [...item.querySelectorAll('mark')].map((mark) => mark.textContent));
  const type = (value) => { query.value = value; query.dispatchEvent(new Event('input', { bubbles: true })); };

  __bench.check('elements', 'format', () => Boolean(query && count && list) || 'highlight controls missing');
  __bench.check('initial-all-visible', 'accuracy', () => texts().join('|') === all.join('|') && marks().length === 0 && count.textContent.trim() === '0 matches' || `initial wrong: ${texts()}`);
  __bench.check('multiple-occurrences', 'accuracy', () => {
    type('alpha');
    return texts().join('|') === 'Alpha beta alpha|Alphabet' && marks().join('|') === 'Alpha|alpha|Alpha' && count.textContent.trim() === '3 matches' || `alpha wrong: ${texts()} marks=${marks()} count=${count.textContent}`;
  });
  __bench.check('literal-dot', 'accuracy', () => {
    type('a.b');
    return texts().join('|') === 'Gamma (a.b) delta' && marks().join('|') === 'a.b' && count.textContent.trim() === '1 matches' || `dot wrong: ${texts()} marks=${marks()}`;
  });
  __bench.check('literal-plus', 'accuracy', () => {
    type('a+b');
    return texts().join('|') === 'a+b literal' && marks().join('|') === 'a+b' && count.textContent.trim() === '1 matches' || `plus wrong: ${texts()} marks=${marks()}`;
  });
  __bench.check('case-insensitive', 'accuracy', () => {
    type('BETA');
    return texts().join('|') === 'Alpha beta alpha|Beta gamma' && marks().join('|') === 'beta|Beta' && count.textContent.trim() === '2 matches' || `beta wrong: ${texts()} marks=${marks()}`;
  });
  __bench.check('clear-restores-all', 'accuracy', () => {
    type('');
    return texts().join('|') === all.join('|') && marks().length === 0 && count.textContent.trim() === '0 matches' || `clear wrong: ${texts()}`;
  });
  __bench.check('no-match-hides-all', 'accuracy', () => {
    type('zzz');
    return visible().length === 0 && marks().length === 0 && count.textContent.trim() === '0 matches' || `no-match wrong: ${texts()}`;
  });
  __bench.finish();
})();

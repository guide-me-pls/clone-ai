(() => {
  const list = document.getElementById('item-list');
  const search = document.getElementById('search');
  const prev = document.getElementById('prev-page');
  const next = document.getElementById('next-page');
  const pageInfo = document.getElementById('page-info');
  const itemCount = document.getElementById('item-count');
  const empty = document.getElementById('empty-state');
  const names = () => [...(list?.querySelectorAll('li') ?? [])].filter(__bench.isVisible).map((item) => item.textContent.trim());
  const type = (value) => { search.value = value; search.dispatchEvent(new Event('input', { bubbles: true })); };

  __bench.check('elements', 'format', () => Boolean(list && search && prev && next && pageInfo && itemCount && empty) || 'missing list controls');
  __bench.check('initial-page', 'accuracy', () => names().join(',') === 'Item 01,Item 02,Item 03,Item 04' && pageInfo.textContent.trim() === 'Page 1 of 3' && itemCount.textContent.trim() === '12 results' && !__bench.isVisible(empty) && prev.disabled === true && next.disabled === false || `initial page wrong: ${names()} ${pageInfo.textContent} ${itemCount.textContent}`);
  __bench.check('next-page', 'accuracy', () => {
    next.click();
    return names().join(',') === 'Item 05,Item 06,Item 07,Item 08' && pageInfo.textContent.trim() === 'Page 2 of 3' && prev.disabled === false && next.disabled === false || `page 2 wrong: ${names()} ${pageInfo.textContent}`;
  });
  __bench.check('last-page-disables-next', 'accuracy', () => {
    next.click();
    return names().join(',') === 'Item 09,Item 10,Item 11,Item 12' && pageInfo.textContent.trim() === 'Page 3 of 3' && next.disabled === true && prev.disabled === false || `last page wrong: ${names()} ${pageInfo.textContent}`;
  });
  __bench.check('previous-page', 'accuracy', () => {
    prev.click();
    return names().join(',') === 'Item 05,Item 06,Item 07,Item 08' && pageInfo.textContent.trim() === 'Page 2 of 3' || `previous wrong: ${names()} ${pageInfo.textContent}`;
  });
  __bench.check('search-resets-page', 'accuracy', () => {
    next.click();
    type('1');
    return pageInfo.textContent.trim() === 'Page 1 of 1' && itemCount.textContent.trim() === '4 results' && names().join(',') === 'Item 01,Item 10,Item 11,Item 12' && next.disabled === true && prev.disabled === true || `search reset wrong: ${names()} ${pageInfo.textContent} ${itemCount.textContent}`;
  });
  __bench.check('clear-search-restores-pages', 'accuracy', () => {
    type('');
    return names().join(',') === 'Item 01,Item 02,Item 03,Item 04' && pageInfo.textContent.trim() === 'Page 1 of 3' && itemCount.textContent.trim() === '12 results' || `clear wrong: ${pageInfo.textContent} ${itemCount.textContent}`;
  });
  __bench.check('empty-state', 'accuracy', () => {
    type('zzz');
    return names().length === 0 && itemCount.textContent.trim() === '0 results' && __bench.isVisible(empty) && empty.textContent.trim() === 'No results' || `empty wrong: ${names()} ${itemCount.textContent} visible=${__bench.isVisible(empty)}`;
  });
  __bench.finish();
})();

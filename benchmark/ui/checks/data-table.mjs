(async () => {
  const search = document.getElementById('table-search');
  const sort = document.getElementById('sort-age');
  const body = document.querySelector('tbody');
  const ageHeader = document.getElementById('age-header');
  const count = document.getElementById('row-count');
  const empty = document.getElementById('empty-state');
  // A filter may remove rows or hide them with [hidden]/CSS. Count only the
  // rows actually visible to the user; hidden rows still exist in the DOM.
  // 过滤可以移除行，也可以用 [hidden]/CSS 隐藏行。只统计用户实际可见的行；
  // 隐藏行仍留在 DOM 中。
  const rows = () => [...document.querySelectorAll('tbody tr')].filter((row) => __bench.isVisible(row));
  const names = () => rows().map((row) => row.children[0]?.textContent.trim());
  const ages = () => rows().map((row) => Number(row.children[2]?.textContent.trim()));
  const waitFor = async (predicate, timeout = 300) => {
    const started = performance.now();
    for (;;) {
      if (predicate()) return true;
      if (performance.now() - started >= timeout) return false;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  const setSearch = (value) => {
    search.value = value;
    search.dispatchEvent(new Event('input', { bubbles: true }));
    search.dispatchEvent(new KeyboardEvent('keyup', { key: 'g', bubbles: true }));
  };
  let firstDirection;
  __bench.check('initial-rows', 'accuracy', () => body && [...names()].sort().join(',') === 'Ada,Ben,Cy' && count.textContent.trim() === '3 rows' && !__bench.isVisible(empty) || `initial table wrong: ${names()} ${count?.textContent}`);
  await __bench.checkAsync('filter-team', 'accuracy', async () => {
    setSearch('eng');
    return await waitFor(() => names().join(',') === 'Ada,Cy' && count.textContent.trim() === '2 rows') || `filter eng gave ${names()}`;
  });
  await __bench.checkAsync('empty-filter', 'accuracy', async () => {
    setSearch('zzz');
    return await waitFor(() => rows().length === 0 && count.textContent.trim() === '0 rows' && __bench.isVisible(empty) && empty.textContent.trim() === 'No results') || 'empty state failed';
  });
  await __bench.checkAsync('clear-filter', 'accuracy', async () => {
    setSearch('');
    return await waitFor(() => rows().length === 3 && count.textContent.trim() === '3 rows' && !__bench.isVisible(empty)) || 'clear filter failed';
  });
  __bench.check('sort-first-direction', 'accuracy', () => {
    sort.click();
    const order = ages().join(',');
    const ariaSort = ageHeader.getAttribute('aria-sort');
    if (order === '29,34,41' && ariaSort === 'ascending') { firstDirection = 'ascending'; return true; }
    if (order === '41,34,29' && ariaSort === 'descending') { firstDirection = 'descending'; return true; }
    return `first sort gave ${order} ${ariaSort}`;
  });
  __bench.check('sort-reverses', 'accuracy', () => {
    if (firstDirection === undefined) return 'first sort did not establish a direction';
    sort.click();
    const expected = firstDirection === 'ascending' ? '41,34,29' : '29,34,41';
    const ariaSort = firstDirection === 'ascending' ? 'descending' : 'ascending';
    return ages().join(',') === expected && ageHeader.getAttribute('aria-sort') === ariaSort || `reverse gave ${ages()} ${ageHeader?.getAttribute('aria-sort')}`;
  });
  __bench.finish();
})();

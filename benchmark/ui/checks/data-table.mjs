(() => {
  const search = document.getElementById('table-search');
  const sort = document.getElementById('sort-age');
  const body = document.querySelector('tbody');
  const ageHeader = document.getElementById('age-header');
  const count = document.getElementById('row-count');
  const empty = document.getElementById('empty-state');
  const rows = () => [...document.querySelectorAll('tbody tr')];
  const names = () => rows().map((row) => row.children[0]?.textContent.trim());
  const ages = () => rows().map((row) => Number(row.children[2]?.textContent.trim()));
  const setSearch = (value) => { search.value = value; search.dispatchEvent(new Event('input', { bubbles: true })); };
  __bench.check('initial-rows', 'accuracy', () => body && names().join(',') === 'Ada,Ben,Cy' && count.textContent.trim() === '3 rows' && !__bench.isVisible(empty) || `initial table wrong: ${names()} ${count?.textContent}`);
  __bench.check('filter-team', 'accuracy', () => {
    setSearch('eng');
    return names().join(',') === 'Ada,Cy' && count.textContent.trim() === '2 rows' || `filter eng gave ${names()}`;
  });
  __bench.check('empty-filter', 'accuracy', () => {
    setSearch('zzz');
    return rows().length === 0 && count.textContent.trim() === '0 rows' && __bench.isVisible(empty) && empty.textContent.trim() === 'No results' || 'empty state failed';
  });
  __bench.check('clear-filter', 'accuracy', () => {
    setSearch('');
    return rows().length === 3 && count.textContent.trim() === '3 rows' && !__bench.isVisible(empty) || 'clear filter failed';
  });
  __bench.check('sort-ascending', 'accuracy', () => {
    sort.click();
    return ages().join(',') === '29,34,41' && ageHeader.getAttribute('aria-sort') === 'ascending' || `ascending gave ${ages()} ${ageHeader?.getAttribute('aria-sort')}`;
  });
  __bench.check('sort-descending', 'accuracy', () => {
    sort.click();
    return ages().join(',') === '41,34,29' && ageHeader.getAttribute('aria-sort') === 'descending' || `descending gave ${ages()}`;
  });
  __bench.finish();
})();

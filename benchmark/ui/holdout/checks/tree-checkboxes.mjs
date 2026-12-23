(() => {
  const all = document.getElementById('all-items');
  const count = document.getElementById('checked-count');
  const groups = { fruit: ['apple', 'banana', 'cherry'], veg: ['carrot', 'pea'], dairy: ['milk', 'cheese'] };
  const group = (name) => document.querySelector(`.group-checkbox[data-group="${name}"]`);
  const item = (name) => document.querySelector(`.item-checkbox[data-item="${name}"]`);
  const itemsOf = (name) => groups[name].map(item);
  const state = (name) => {
    const g = group(name);
    const on = itemsOf(name).filter((el) => el.checked).length;
    return { on, total: groups[name].length, checked: g.checked, indeterminate: g.indeterminate };
  };

  __bench.check('elements', 'format', () => Boolean(all && count) && ['fruit', 'veg', 'dairy'].every((name) => Boolean(group(name)) && groups[name].every((value) => Boolean(item(value)))) || 'checkbox tree elements missing');
  __bench.check('initial-unchecked', 'accuracy', () => Object.keys(groups).every((name) => state(name).on === 0 && state(name).checked === false && state(name).indeterminate === false) && all.checked === false && all.indeterminate === false && count.textContent.trim() === '0 selected' || `initial wrong ${count.textContent}`);
  __bench.check('one-child-indeterminate', 'accuracy', () => {
    item('apple').click();
    const fruit = state('fruit');
    return fruit.on === 1 && fruit.checked === false && fruit.indeterminate === true && all.checked === false && all.indeterminate === true && count.textContent.trim() === '1 selected' || `after apple ${JSON.stringify(fruit)}`;
  });
  __bench.check('group-checked-when-all-children-on', 'accuracy', () => {
    item('banana').click();
    item('cherry').click();
    const fruit = state('fruit');
    return fruit.on === 3 && fruit.checked === true && fruit.indeterminate === false && all.checked === false && all.indeterminate === true && count.textContent.trim() === '3 selected' || `all fruit ${JSON.stringify(fruit)}`;
  });
  __bench.check('group-click-toggles-children', 'accuracy', () => {
    group('fruit').click();
    const fruit = state('fruit');
    return fruit.on === 0 && fruit.checked === false && fruit.indeterminate === false && all.indeterminate === false && all.checked === false && count.textContent.trim() === '0 selected' || `group toggle off ${JSON.stringify(fruit)}`;
  });
  __bench.check('group-click-selects-children', 'accuracy', () => {
    group('veg').click();
    const veg = state('veg');
    return veg.on === 2 && veg.checked === true && veg.indeterminate === false && all.indeterminate === true && all.checked === false && count.textContent.trim() === '2 selected' || `group toggle on ${JSON.stringify(veg)}`;
  });
  __bench.check('all-click-selects-everything', 'accuracy', () => {
    all.click();
    return all.checked === true && all.indeterminate === false && count.textContent.trim() === '7 selected' && Object.keys(groups).every((name) => state(name).checked === true && state(name).indeterminate === false && state(name).on === state(name).total) || `all on wrong ${count.textContent}`;
  });
  __bench.check('all-click-clears-everything', 'accuracy', () => {
    all.click();
    return all.checked === false && all.indeterminate === false && count.textContent.trim() === '0 selected' && Object.keys(groups).every((name) => state(name).checked === false && state(name).indeterminate === false && state(name).on === 0) || `all off wrong ${count.textContent}`;
  });
  __bench.check('child-updates-parents', 'accuracy', () => {
    item('cheese').click();
    const dairy = state('dairy');
    return dairy.on === 1 && dairy.checked === false && dairy.indeterminate === true && all.indeterminate === true && count.textContent.trim() === '1 selected' || `cheese ${JSON.stringify(dairy)}`;
  });
  __bench.finish();
})();

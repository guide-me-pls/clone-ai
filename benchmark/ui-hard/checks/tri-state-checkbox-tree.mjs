(async () => {


const pa = document.getElementById('parent-a');
const kidsA = [...document.querySelectorAll('.child-a')];
const countEl = document.getElementById('tree-count');
__bench.check('initial-zero', 'accuracy', () => !pa.checked && !pa.indeterminate && countEl.textContent.trim() === '0' || 'initial state wrong');
__bench.check('one-child-makes-indeterminate-property-and-aria', 'accuracy', () => {
  kidsA[0].click();
  return pa.indeterminate === true && pa.getAttribute('aria-checked') === 'mixed' && !pa.checked && countEl.textContent.trim() === '1' || 'indeterminate failed: ind=' + pa.indeterminate + ' aria=' + pa.getAttribute('aria-checked');
});
__bench.check('all-children-clear-indeterminate', 'accuracy', () => {
  kidsA[1].click();
  return pa.indeterminate === false && pa.checked === true && pa.getAttribute('aria-checked') === 'true' && countEl.textContent.trim() === '2' || 'all checked failed';
});
__bench.check('parent-click-toggles-children-and-other-group-independent', 'accuracy', () => {
  pa.click();
  const cleared = !kidsA[0].checked && !kidsA[1].checked && countEl.textContent.trim() === '0' && pa.indeterminate === false;
  document.querySelector('.child-b').click();
  return cleared && !pa.checked && countEl.textContent.trim() === '1' || 'parent cascade or group isolation failed';
});

__bench.check('programmatic-change-events-cascade', 'accuracy', () => {
  const pb = document.getElementById('parent-b');
  const kb = [...document.querySelectorAll('.child-b')];
  kb.forEach((k) => { k.checked = false; k.dispatchEvent(new Event('change', { bubbles: true })); });
  pb.checked = true;
  pb.dispatchEvent(new Event('change', { bubbles: true }));
  const cascaded = kb.every((k) => k.checked) && pb.indeterminate === false;
  kb[0].checked = false;
  kb[0].dispatchEvent(new Event('change', { bubbles: true }));
  const mixed = pb.indeterminate === true && pb.getAttribute('aria-checked') === 'mixed' && Number(countEl.textContent.trim()) === document.querySelectorAll('.child-a:checked, .child-b:checked').length && kb[1].checked;
  return cascaded && mixed || 'programmatic change failed: count=' + countEl.textContent;
});
__bench.finish();
})();

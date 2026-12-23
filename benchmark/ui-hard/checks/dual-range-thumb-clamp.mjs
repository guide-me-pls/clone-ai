(async () => {


const minT = document.getElementById('min-thumb');
const maxT = document.getElementById('max-thumb');
const label = document.getElementById('range-label');
const fill = document.getElementById('range-fill');
const fire = (el) => { el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); };
__bench.check('initial-label-and-fill', 'accuracy', () => minT.value === '20' && maxT.value === '80' && label.textContent.trim() === '20 - 80' && fill.style.left === '20%' && fill.style.width === '60%' || 'initial wrong: ' + label.textContent + ' ' + fill.style.left + '/' + fill.style.width);
__bench.check('min-cannot-cross-above-max', 'accuracy', () => {
  minT.value = '95';
  fire(minT);
  return Number(minT.value) <= Number(maxT.value) && minT.value === '80' && label.textContent.trim() === '80 - 80' && fill.style.width === '0%' || 'min crossed max: ' + minT.value + '/' + maxT.value;
});
__bench.check('max-cannot-cross-below-min', 'accuracy', () => {
  maxT.value = '10';
  fire(maxT);
  return Number(maxT.value) >= Number(minT.value) && maxT.value === '80' || 'max crossed below min: ' + minT.value + '/' + maxT.value;
});
__bench.check('normal-move-updates-label', 'accuracy', () => {
  minT.value = '30'; fire(minT);
  maxT.value = '60'; fire(maxT);
  return label.textContent.trim() === '30 - 60' && fill.style.left === '30%' && fill.style.width === '30%' || 'normal update failed';
});

__bench.check('input-event-alone-sufficient', 'accuracy', () => {
  minT.value = '10';
  minT.dispatchEvent(new Event('input', { bubbles: true }));
  maxT.value = '5';
  maxT.dispatchEvent(new Event('input', { bubbles: true }));
  return minT.value === '10' && maxT.value === '10' && label.textContent.trim() === '10 - 10' || 'input-only event clamp failed: ' + minT.value + '/' + maxT.value;
});
__bench.finish();
})();

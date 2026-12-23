(async () => {


const vp = document.getElementById('viewport');
const rows = () => [...document.querySelectorAll('.row')];
const indices = () => rows().map((r) => Number(r.dataset.index));
__bench.check('windowed-dom-initial', 'accuracy', () => rows().length > 0 && rows().length <= 60 && indices().includes(0) && indices().includes(16) && rows().some((r) => r.dataset.index === '0' && r.textContent.trim() === 'Item 0') || 'initial window wrong, count=' + rows().length);
__bench.check('scroll-renders-middle-window', 'accuracy', () => {
  vp.scrollTop = 2400;
  vp.dispatchEvent(new Event('scroll'));
  return indices().includes(100) && !indices().includes(0) && rows().length <= 60 && rows().some((r) => r.dataset.index === '100' && r.textContent.trim() === 'Item 100') || 'scroll window wrong: first=' + Math.min(...indices());
});
__bench.check('jump-button-scrolls-to-5000', 'accuracy', () => {
  document.getElementById('jump-index').value = '5000';
  document.getElementById('jump-btn').click();
  const visible = rows().some((r) => r.dataset.index === '5000');
  const midOk = Math.abs(vp.scrollTop - 120000) < 30 && visible && rows().length <= 60;
  vp.scrollTop = 239600;
  vp.dispatchEvent(new Event('scroll'));
  const allIdx = indices();
  const bottomOk = allIdx.includes(9999) && allIdx.every((i) => Number.isInteger(i) && i >= 0 && i <= 9999) && rows().length <= 60 && rows().every((r) => r.textContent.trim() === 'Item ' + r.dataset.index);
  return midOk && bottomOk || 'jump/bottom window failed';
});

__bench.finish();
})();

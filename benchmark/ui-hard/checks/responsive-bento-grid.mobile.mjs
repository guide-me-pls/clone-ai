(async () => {


const cards = [...document.querySelectorAll('#dash-grid > .card')];
const byArea = Object.fromEntries(cards.map((c) => [c.dataset.area, c]));
const rect = (el) => el.getBoundingClientRect();
const tracks = () => (getComputedStyle(document.getElementById('dash-grid')).gridTemplateColumns || '').split(/\s+/).filter(Boolean).map((v) => parseFloat(v));
const w = window.innerWidth;
__bench.check('four-cards-direct-children', 'format', () => document.getElementById('dash-grid') && cards.length === 4 && cards.map((c) => c.dataset.area).join(',') === 'summary,chart,orders,notes' || 'expected 4 direct cards in order');
__bench.check('grid-track-count', 'accuracy', () => {
  const t = tracks();
  const expected = w >= 1000 ? 12 : w >= 600 ? 6 : 1;
  return getComputedStyle(document.getElementById('dash-grid')).display === 'grid' && t.length === expected && t.every((x) => x > 0 && Math.abs(x - t[0]) < 2) || 'tracks=' + t.join(',');
});
__bench.check('card-styling', 'relevance', () => cards.length === 4 && cards.every((c) => parseFloat(getComputedStyle(c).paddingLeft) >= 12 && parseFloat(getComputedStyle(c).borderTopLeftRadius) >= 8) || 'card padding/radius too small');
__bench.check('layout-geometry', 'accuracy', () => {
  if (!byArea.summary || !byArea.chart || !byArea.orders || !byArea.notes) return 'missing cards';
  const s = rect(byArea.summary), c = rect(byArea.chart), o = rect(byArea.orders), n = rect(byArea.notes);
  if (w >= 1000) {
    return Math.abs(s.top - c.top) < 3 && Math.abs(c.top - o.top) < 3 && Math.abs(s.width - o.width) < 4 && c.width > s.width * 1.8 && n.top >= s.bottom - 1 && n.width > s.width * 3 || 'desktop geometry wrong';
  }
  if (w >= 600) {
    return Math.abs(s.top - c.top) < 3 && Math.abs(s.width - c.width) < 5 && o.top >= s.bottom - 2 && Math.abs(o.top - n.top) < 3 && Math.abs(o.width - s.width) < 5 || 'tablet geometry wrong ' + JSON.stringify({s:[s.top,s.bottom,s.width],c:[c.top,c.width],o:[o.top,o.width],n:[n.top,n.width]});
  }
  return s.top < c.top && c.top < o.top && o.top < n.top && Math.abs(s.left - n.left) < 3 && Math.abs(s.width - n.width) < 4 && c.top >= s.bottom - 2 || 'mobile stacking wrong';
});

__bench.finish();
})();

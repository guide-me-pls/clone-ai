(async () => {


const scroller = document.getElementById('scroller');
const links = [...document.querySelectorAll('.spy-link')];
const activeLink = () => links.filter((l) => l.getAttribute('aria-current') === 'true' && l.classList.contains('active'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
__bench.check('sticky-css-and-container', 'accuracy', () => {
  const cs = getComputedStyle(document.getElementById('top-bar'));
  return getComputedStyle(scroller).overflowY !== 'visible' && scroller.clientHeight <= 310 && (cs.position === 'sticky' || cs.position === 'fixed') || 'sticky header/overflow wrong: pos=' + cs.position;
});
await __bench.checkAsync('initial-intro-active', 'accuracy', async () => {
  scroller.scrollTop = 0;
  scroller.dispatchEvent(new Event('scroll'));
  await sleep(60);
  return activeLink().length === 1 && activeLink()[0].getAttribute('href') === '#sec-intro' || 'intro not active';
});
await __bench.checkAsync('scroll-spy-updates-api-and-faq', 'accuracy', async () => {
  const api = document.getElementById('sec-api');
  scroller.scrollTop = api.offsetTop - 30;
  scroller.dispatchEvent(new Event('scroll'));
  await sleep(80);
  const apiOn = activeLink().length === 1 && activeLink()[0].getAttribute('href') === '#sec-api';
  const faq = document.getElementById('sec-faq');
  scroller.scrollTop = faq.offsetTop - 30;
  scroller.dispatchEvent(new Event('scroll'));
  await sleep(80);
  return apiOn && activeLink().length === 1 && activeLink()[0].getAttribute('href') === '#sec-faq' || 'scroll spy did not follow sections: active=' + activeLink().map((l) => l.getAttribute('href')).join(',');
});
await __bench.checkAsync('click-prevents-jump-and-activates', 'accuracy', async () => {
  links[1].click();
  await sleep(40);
  return activeLink().length === 1 && activeLink()[0].getAttribute('href') === '#sec-api' && scroller.scrollTop > 300 && scroller.scrollTop < 1000 || 'click scroll failed: ' + scroller.scrollTop;
});

__bench.finish();
})();

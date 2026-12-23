(async () => {


const area = document.getElementById('raw-html');
const out = document.getElementById('sanitized-output');
const run = (html) => { area.value = html; document.getElementById('sanitize-btn').click(); };
__bench.check('keeps-safe-formatting-and-count', 'accuracy', () => {
  run('<p>Hello <strong>world</strong> &amp; <a href="/docs" title="Docs">docs</a></p>');
  const cnt = Number(document.getElementById('status-count')?.textContent.trim());
  return out.querySelectorAll('p').length === 1 && out.querySelectorAll('strong').length === 1 && out.querySelector('a')?.getAttribute('href') === '/docs' && out.textContent.includes('world') && cnt === 3 || 'safe markup stripped/cnt wrong: ' + out.innerHTML + ' cnt=' + cnt;
});
__bench.check('strips-script-svg-and-events', 'accuracy', () => {
  run('<p onclick="window.__pwn=1" style="color:red">Hi</p><script>window.__pwn=2<\/script><svg onload="window.__pwn=3"><circle></circle></svg><img src=x onerror="window.__pwn=4"><p>After</p>');
  const html = out.innerHTML;
  return !out.querySelector('script,svg,img') && !/on\w+=/i.test(html) && !html.includes('style=') && out.textContent.includes('Hi') && out.textContent.includes('After') || 'unsafe tags/attrs survived: ' + html;
});
__bench.check('blocks-obfuscated-javascript-urls', 'accuracy', () => {
  run('<a href="jav&#x61;script:alert(1)">one</a><a href=" &#14; javascript:alert(2)">two</a><a href="DATA:text/html,x">three</a><a href="https://example.com/a">four</a><a href="//evil.com">five</a>');
  const links = [...out.querySelectorAll('a')];
  return links.length === 5 && links[0].getAttribute('href') === null && links[1].getAttribute('href') === null && links[2].getAttribute('href') === null && links[3].getAttribute('href') === 'https://example.com/a' && links[4].getAttribute('href') === null || 'href filter wrong: ' + out.innerHTML;
});
__bench.check('unwraps-unknown-tags-drops-math-style', 'accuracy', () => {
  run('<article><section>Keep <b>bold</b></section></article><math><mtext>evilmath</mtext></math><style>body{display:none}</style><code class="code-inline" onclick="x()">y=1</code>');
  return out.querySelectorAll('article,section,math,style').length === 0 && out.textContent.includes('Keep bold') && !out.textContent.includes('evilmath') && out.querySelector('code')?.getAttribute('class') === 'code-inline' && !out.querySelector('code').hasAttribute('onclick') || 'unwrap/drop wrong: ' + out.innerHTML;
});

__bench.finish();
})();

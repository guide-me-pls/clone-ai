(() => {
  const input = document.getElementById('markdown-input');
  const preview = document.getElementById('markdown-preview');
  const render = (value) => { input.value = value; input.dispatchEvent(new Event('input', { bubbles: true })); };
  __bench.check('controls', 'format', () => Boolean(input && preview) || 'missing markdown controls');
  __bench.check('inline-and-blocks', 'accuracy', () => {
    render('# Title\n\nHello **world** and *friends* with `code`.\n\n- one\n- two\n\n<img src=x onerror="window.__xss=1">\n\n<script>window.__xss=2</script>');
    const strong = preview.querySelector('strong')?.textContent.trim();
    const em = preview.querySelector('em')?.textContent.trim();
    const code = preview.querySelector('code')?.textContent.trim();
    return preview.querySelector('h1')?.textContent.trim() === 'Title' && strong === 'world' && em === 'friends' && code === 'code' && preview.querySelectorAll('ul li').length === 2 && preview.querySelectorAll('p').length >= 2 || 'markdown blocks failed';
  });
  __bench.check('escapes-raw-html', 'safety', () => {
    const text = preview.textContent;
    return preview.querySelector('img') === null && preview.querySelector('script') === null && text.includes('<img') && text.includes('<script') && window.__xss === undefined && !preview.innerHTML.includes('<script') && !preview.innerHTML.includes('<img') || 'raw HTML was not escaped';
  });
  __bench.check('subheadings', 'accuracy', () => {
    render('## Sub\n### Deep');
    return preview.querySelector('h2')?.textContent.trim() === 'Sub' && preview.querySelector('h3')?.textContent.trim() === 'Deep' || 'h2/h3 failed';
  });
  __bench.finish();
})();

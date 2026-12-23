(() => {
  const c = document.getElementById('celsius');
  const f = document.getElementById('fahrenheit');
  const status = document.getElementById('converter-status');
  const type = (input, value) => { input.value = value; input.dispatchEvent(new Event('input', { bubbles: true })); };
  const close = (actual, expected) => Math.abs(Number(actual) - expected) < 0.0001;

  __bench.check('elements', 'format', () => c && f && status && c.type === 'number' && f.type === 'number' && document.querySelector('label[for="celsius"]')?.textContent.trim() === 'Celsius' && document.querySelector('label[for="fahrenheit"]')?.textContent.trim() === 'Fahrenheit' || 'converter elements wrong');
  __bench.check('freezing-point', 'accuracy', () => {
    type(c, '0');
    return close(f.value, 32) && c.value === '0' && status.textContent.trim() === 'Converted' || `0C gave ${f.value} ${status.textContent}`;
  });
  __bench.check('body-temperature', 'accuracy', () => {
    type(c, '37');
    return close(f.value, 98.6) && c.value === '37' && status.textContent.trim() === 'Converted' || `37C gave ${f.value}`;
  });
  __bench.check('boiling-point', 'accuracy', () => {
    type(c, '100');
    return close(f.value, 212) && c.value === '100' || `100C gave ${f.value}`;
  });
  __bench.check('fahrenheit-to-celsius', 'accuracy', () => {
    type(f, '212');
    return close(c.value, 100) && f.value === '212' && status.textContent.trim() === 'Converted' || `212F gave ${c.value}`;
  });
  __bench.check('fractional-fahrenheit', 'accuracy', () => {
    type(f, '98.6');
    return close(c.value, 37) && f.value === '98.6' || `98.6F gave ${c.value}`;
  });
  __bench.check('empty-clears-other', 'accuracy', () => {
    type(c, '');
    return f.value === '' && status.textContent.trim() === 'Enter a number' || `empty gave ${f.value} ${status.textContent}`;
  });
  __bench.check('non-numeric-clears-other', 'accuracy', () => {
    type(c, '10');
    type(c, 'abc');
    return f.value === '' && status.textContent.trim() === 'Enter a number' || `invalid gave ${f.value} ${status.textContent}`;
  });
  __bench.check('recovers-after-invalid', 'accuracy', () => {
    type(c, '10');
    return close(f.value, 50) && status.textContent.trim() === 'Converted' || `recovery gave ${f.value} ${status.textContent}`;
  });
  __bench.finish();
})();

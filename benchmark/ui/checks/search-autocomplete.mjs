(async () => {
  const input = document.getElementById('city-search');
  const list = document.getElementById('suggestions');
  const selection = document.getElementById('selection');
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const setValue = (value) => { input.value = value; input.dispatchEvent(new Event('input', { bubbles: true })); };
  const options = () => [...document.querySelectorAll('#suggestions [role=option]')];
  try {
    __bench.check('autocomplete-controls', 'format', () => input && list?.getAttribute('role') === 'listbox' && selection && !__bench.isVisible(list) || 'missing autocomplete controls');
    await __bench.checkAsync('filter-b', 'accuracy', async () => {
      setValue('b');
      await wait(30);
      return options().length === 4 && input.getAttribute('aria-expanded') === 'true' && __bench.isVisible(list) || `query b gave ${options().map((item) => item.textContent)}`;
    });
    let firstActive = '';
    await __bench.checkAsync('arrow-highlight', 'accuracy', async () => {
      input.focus();
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      await wait(10);
      const active = options().filter((item) => item.classList.contains('active'));
      firstActive = active[0]?.textContent.trim() ?? '';
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      await wait(10);
      const activeAfter = options().filter((item) => item.classList.contains('active'));
      return active.length === 1 && activeAfter.length === 1 && activeAfter[0] !== active[0] || 'ArrowDown did not move highlight';
    });
    await __bench.checkAsync('enter-selects', 'accuracy', async () => {
      const activeText = document.querySelector('#suggestions [role=option].active')?.textContent.trim() ?? '';
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await wait(10);
      return activeText.length > 0 && selection.textContent.trim() === `Selected: ${activeText}` && input.getAttribute('aria-expanded') === 'false' && options().length === 0 || `Enter selected ${selection.textContent}`;
    });
    await __bench.checkAsync('click-option', 'accuracy', async () => {
      setValue('ber');
      await wait(30);
      const optionsNow = options();
      const berlin = optionsNow.find((item) => item.textContent.trim() === 'Berlin');
      if (!berlin) return 'Berlin suggestion missing';
      berlin.click();
      await wait(10);
      return selection.textContent.trim() === 'Selected: Berlin' && input.getAttribute('aria-expanded') === 'false' || 'click selection failed';
    });
  } finally {
    __bench.finish();
  }
})();

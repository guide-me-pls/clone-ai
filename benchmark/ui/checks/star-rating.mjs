(() => {
  const stars = [...document.querySelectorAll('.star')];
  const output = document.getElementById('rating-output');
  const selected = () => stars.filter((star) => star.classList.contains('selected')).length;
  const star = (value) => document.querySelector(`.star[data-value="${value}"]`);
  __bench.check('five-stars', 'format', () => stars.length === 5 && [1, 2, 3, 4, 5].every((value) => star(value)?.getAttribute('aria-label')?.includes(`${value} out of 5`)) || 'stars or labels wrong');
  __bench.check('initial-zero', 'accuracy', () => output.textContent.trim() === 'Rating: 0 / 5' && selected() === 0 || 'initial rating wrong');
  __bench.check('click-three', 'accuracy', () => {
    star(3).click();
    const pressed = [1, 2, 3, 4, 5].map((value) => star(value).getAttribute('aria-pressed'));
    return output.textContent.trim() === 'Rating: 3 / 5' && selected() === 3 && pressed.join(',') === 'true,true,true,false,false' || `click 3 gave ${output.textContent} ${pressed}`;
  });
  __bench.check('arrow-right', 'accuracy', () => {
    star(3).focus();
    star(3).dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    return output.textContent.trim() === 'Rating: 4 / 5' && selected() === 4 && localStorage.getItem('rating') === '4' || `ArrowRight gave ${output.textContent}`;
  });
  __bench.check('arrow-left', 'accuracy', () => {
    star(4).dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    return output.textContent.trim() === 'Rating: 3 / 5' && selected() === 3 && localStorage.getItem('rating') === '3' || `ArrowLeft gave ${output.textContent}`;
  });
  __bench.check('click-one', 'accuracy', () => {
    star(1).click();
    return output.textContent.trim() === 'Rating: 1 / 5' && selected() === 1 || 'click 1 failed';
  });
  __bench.finish();
})();

(() => {
  const slides = [...document.querySelectorAll('.slide')];
  const dots = [...document.querySelectorAll('.dot')];
  const previous = document.getElementById('prev-slide');
  const next = document.getElementById('next-slide');
  const status = document.getElementById('slide-status');
  const visibleIndex = () => {
    const visible = slides.map((slide) => __bench.isVisible(slide));
    return visible.filter(Boolean).length === 1 ? visible.indexOf(true) : -1;
  };
  __bench.check('slides', 'format', () => slides.length === 3 && ['Slide one', 'Slide two', 'Slide three'].every((title, index) => slides[index].textContent.includes(title)) && dots.length === 3 || 'slides wrong');
  __bench.check('initial-slide', 'accuracy', () => visibleIndex() === 0 && status.textContent.trim() === '1 / 3' && dots[0].classList.contains('active') && dots[0].getAttribute('aria-current') === 'true' || 'initial carousel wrong');
  __bench.check('next-slide', 'accuracy', () => {
    next.click();
    return visibleIndex() === 1 && status.textContent.trim() === '2 / 3' && dots[1].classList.contains('active') && dots[1].getAttribute('aria-current') === 'true' || 'next failed';
  });
  __bench.check('next-wraps', 'accuracy', () => {
    next.click();
    next.click();
    return visibleIndex() === 0 && status.textContent.trim() === '1 / 3' || 'next wrap failed';
  });
  __bench.check('prev-wraps', 'accuracy', () => {
    previous.click();
    return visibleIndex() === 2 && status.textContent.trim() === '3 / 3' || 'prev wrap failed';
  });
  __bench.check('dot-jumps', 'accuracy', () => {
    dots.find((dot) => dot.dataset.index === '1').click();
    return visibleIndex() === 1 && status.textContent.trim() === '2 / 3' && dots[1].classList.contains('active') || 'dot jump failed';
  });
  __bench.finish();
})();

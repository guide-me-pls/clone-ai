(() => {
  const step = (number) => document.querySelector(`.step[data-step="${number}"]`);
  const indicator = document.getElementById('step-indicator');
  const error = document.getElementById('step-error');
  const nameInput = document.getElementById('full-name');
  const emailInput = document.getElementById('email');
  const summary = document.getElementById('summary');
  const done = document.getElementById('done-message');
  const click = (id) => document.getElementById(id).click();
  const type = (input, value) => { input.value = value; input.dispatchEvent(new Event('input', { bubbles: true })); };
  const onlyStep = (number) => [1, 2, 3].every((candidate) => __bench.isVisible(step(candidate)) === (candidate === number));

  __bench.check('initial-state', 'format', () => onlyStep(1) && indicator.textContent.trim() === 'Step 1 of 3' && !__bench.isVisible(summary) && !__bench.isVisible(done) || 'initial wizard state wrong');
  __bench.check('empty-name-blocked', 'accuracy', () => {
    click('next-1');
    return onlyStep(1) && indicator.textContent.trim() === 'Step 1 of 3' && error.textContent.trim().length > 0 && __bench.isVisible(error) || 'empty name advanced or no error';
  });
  __bench.check('valid-name-advances', 'accuracy', () => {
    type(nameInput, 'Ada Lovelace');
    click('next-1');
    return onlyStep(2) && indicator.textContent.trim() === 'Step 2 of 3' && error.textContent.trim() === '' || `valid name did not advance: ${indicator.textContent}`;
  });
  __bench.check('back-preserves-name', 'accuracy', () => {
    click('back-2');
    return onlyStep(1) && nameInput.value === 'Ada Lovelace' || 'back lost the name';
  });
  __bench.check('invalid-email-blocked', 'accuracy', () => {
    click('next-1');
    type(emailInput, 'ada.example.com');
    click('next-2');
    return onlyStep(2) && indicator.textContent.trim() === 'Step 2 of 3' && error.textContent.trim().length > 0 || 'invalid email advanced or no error';
  });
  __bench.check('valid-email-advances', 'accuracy', () => {
    type(emailInput, 'ada@example.com');
    click('next-2');
    return onlyStep(3) && indicator.textContent.trim() === 'Step 3 of 3' && error.textContent.trim() === '' || 'valid email did not advance';
  });
  __bench.check('back-preserves-email', 'accuracy', () => {
    click('back-3');
    return onlyStep(2) && emailInput.value === 'ada@example.com' || 'back lost the email';
  });
  __bench.check('finish-shows-summary', 'accuracy', () => {
    click('next-2');
    click('submit');
    return [1, 2, 3].every((number) => !__bench.isVisible(step(number))) && __bench.isVisible(summary) && summary.textContent.trim() === 'Name: Ada Lovelace; Email: ada@example.com' && __bench.isVisible(done) && done.textContent.trim() === 'All set' || `summary wrong: ${summary.textContent} / ${done.textContent}`;
  });
  __bench.finish();
})();

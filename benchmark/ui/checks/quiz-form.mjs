(() => {
  const form = document.querySelector('form');
  const submit = document.getElementById('submit-quiz');
  const result = document.getElementById('quiz-result');
  const unanswered = document.getElementById('unanswered-count');
  const choose = (name, value) => {
    const input = document.querySelector(`input[name="${name}"][value="${value}"]`);
    if (!input) throw new Error(`missing ${name}=${value}`);
    input.checked = true;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  };
  __bench.check('quiz-controls', 'format', () => form && submit && result && unanswered && ['q1', 'q2', 'q3'].every((name) => document.querySelectorAll(`input[name="${name}"]`).length === 3) || 'quiz controls missing');
  __bench.check('empty-submit', 'accuracy', () => {
    submit.click();
    return result.textContent.trim() === 'Answer all questions' && unanswered.textContent.trim() === 'Unanswered: 3' || `empty submit gave ${result.textContent}`;
  });
  __bench.check('partial-unanswered', 'accuracy', () => {
    choose('q1', '4');
    choose('q2', 'Tokyo');
    submit.click();
    return unanswered.textContent.trim() === 'Unanswered: 1' && result.textContent.trim() === 'Answer all questions' || 'partial submit did not require all answers';
  });
  __bench.check('score-two', 'accuracy', () => {
    choose('q3', 'HighText Machine Language');
    submit.click();
    return result.textContent.trim() === 'Score: 2/3' && unanswered.textContent.trim() === 'Unanswered: 0' || `scoring gave ${result.textContent}`;
  });
  __bench.check('rescore-one', 'accuracy', () => {
    choose('q2', 'Beijing');
    submit.click();
    return result.textContent.trim() === 'Score: 1/3' || `rescoring gave ${result.textContent}`;
  });
  __bench.finish();
})();

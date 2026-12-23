(() => {
  const input = document.getElementById('password');
  const submit = document.getElementById('submit-password');
  const label = document.getElementById('strength-label');
  const rules = [...document.querySelectorAll('.rule')];
  const order = ['length', 'upper', 'digit', 'symbol'];
  const labels = ['At least 8 characters', 'One uppercase letter', 'One number', 'One symbol'];
  const met = (name) => rules.find((rule) => rule.dataset.rule === name)?.dataset.met;
  const allMet = (states) => order.every((name, index) => met(name) === states[index]);
  const type = (value) => { input.value = value; input.dispatchEvent(new Event('input', { bubbles: true })); };

  __bench.check('elements', 'format', () => input && input.type === 'password' && submit && submit.textContent.trim() === 'Continue' && label && rules.length === 4 && order.every((name, index) => rules[index].dataset.rule === name && rules[index].textContent.trim() === labels[index]) || 'password checker elements wrong');
  __bench.check('initial-empty', 'accuracy', () => allMet(['false', 'false', 'false', 'false']) && label.textContent.trim() === 'Weak' && submit.disabled === true || `initial wrong ${label.textContent}`);
  __bench.check('short-lowercase', 'accuracy', () => {
    type('abc');
    return allMet(['false', 'false', 'false', 'false']) && label.textContent.trim() === 'Weak' && submit.disabled === true || 'short input wrong';
  });
  __bench.check('three-rules-fair', 'accuracy', () => {
    type('Abcdefg1');
    return allMet(['true', 'true', 'true', 'false']) && label.textContent.trim() === 'Fair' && submit.disabled === true || `three rules wrong ${label.textContent}`;
  });
  __bench.check('all-rules-strong', 'accuracy', () => {
    type('Abcdefg1!');
    return allMet(['true', 'true', 'true', 'true']) && label.textContent.trim() === 'Strong' && submit.disabled === false || `strong wrong ${label.textContent}`;
  });
  __bench.check('missing-uppercase-is-fair', 'accuracy', () => {
    type('abcdefg1!');
    return allMet(['true', 'false', 'true', 'true']) && label.textContent.trim() === 'Fair' && submit.disabled === true || `missing upper wrong ${label.textContent}`;
  });
  __bench.check('clearing-resets', 'accuracy', () => {
    type('');
    return allMet(['false', 'false', 'false', 'false']) && label.textContent.trim() === 'Weak' && submit.disabled === true || 'clearing did not reset';
  });
  __bench.finish();
})();

(() => {
  const form = document.querySelector('form');
  const email = document.getElementById('email');
  const password = document.getElementById('password');
  const confirm = document.getElementById('confirm');
  const errors = ['email-error', 'password-error', 'confirm-error'].map((id) => document.getElementById(id));
  const submit = [...document.querySelectorAll('button')].find((button) => button.textContent.trim() === 'Create account');
  const status = document.getElementById('form-status');
  const setValue = (input, value) => { input.value = value; input.dispatchEvent(new Event('input', { bubbles: true })); };
  __bench.check('controls-exist', 'format', () => Boolean(form && email && password && confirm && errors.every(Boolean) && submit && status) || 'missing form controls');
  __bench.check('empty-submit-invalid', 'accuracy', () => {
    submit.click();
    return errors.every((element) => element.textContent.trim().length > 0) && [email, password, confirm].every((input) => input.getAttribute('aria-invalid') === 'true') || 'empty submit not flagged';
  });
  __bench.check('bad-values-invalid', 'accuracy', () => {
    setValue(email, 'a@b');
    setValue(password, 'short');
    setValue(confirm, 'different');
    submit.click();
    return email.getAttribute('aria-invalid') === 'true' && password.getAttribute('aria-invalid') === 'true' && confirm.getAttribute('aria-invalid') === 'true' || 'invalid values accepted';
  });
  __bench.check('valid-submit', 'accuracy', () => {
    setValue(email, 'person@example.test');
    setValue(password, 'password1');
    setValue(confirm, 'password1');
    submit.click();
    return status.textContent.trim() === 'Account created' && errors.every((element) => element.textContent.trim() === '') && [email, password, confirm].every((input) => input.getAttribute('aria-invalid') === 'false') && document.querySelector('form') !== null || 'valid submit failed';
  });
  __bench.finish();
})();

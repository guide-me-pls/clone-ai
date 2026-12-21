(() => {
  const columns = ['todo', 'doing', 'done'].map((status) => document.querySelector(`[data-status="${status}"]`));
  const cardsIn = (status) => [...document.querySelectorAll(`[data-status="${status}"] .card`)];
  const countIn = (status) => Number.parseInt(document.querySelector(`[data-status="${status}"] .count`)?.textContent.trim() ?? '', 10);
  const input = document.getElementById('new-card');
  const add = document.getElementById('add-card');
  const submit = () => add.click();
  __bench.check('three-columns', 'format', () => columns.every(Boolean) && ['To do', 'Doing', 'Done'].every((label, index) => columns[index].textContent.includes(label)) && columns.every((column) => column.querySelector('.cards') && column.querySelector('.count')) || 'columns incomplete');
  __bench.check('initial-counts', 'accuracy', () => ['todo', 'doing', 'done'].every((status) => countIn(status) === 0 && cardsIn(status).length === 0) || 'initial counts wrong');
  __bench.check('add-card-click', 'accuracy', () => {
    input.value = 'Fix login';
    submit();
    return cardsIn('todo').length === 1 && cardsIn('todo')[0].textContent.includes('Fix login') && countIn('todo') === 1 || 'add card failed';
  });
  __bench.check('enter-adds-card', 'accuracy', () => {
    input.value = 'Write docs';
    const form = input.closest('form');
    if (form) form.requestSubmit();
    else input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    return cardsIn('todo').length === 2 && cardsIn('todo')[1].textContent.includes('Write docs') && countIn('todo') === 2 || 'Enter/form add failed';
  });
  __bench.check('move-todo-doing', 'accuracy', () => {
    cardsIn('todo')[0].querySelector('.move-next').click();
    return cardsIn('todo').length === 1 && cardsIn('doing').length === 1 && countIn('todo') === 1 && countIn('doing') === 1 || 'move to doing failed';
  });
  __bench.check('move-doing-done', 'accuracy', () => {
    cardsIn('doing')[0].querySelector('.move-next').click();
    return cardsIn('doing').length === 0 && cardsIn('done').length === 1 && countIn('doing') === 0 && countIn('done') === 1 || 'move to done failed';
  });
  __bench.finish();
})();

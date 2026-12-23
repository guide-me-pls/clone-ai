(async () => {


const todo = document.getElementById('todo-list');
const done = document.getElementById('done-list');
const ids = (ul) => [...ul.querySelectorAll('li')].map((li) => li.dataset.id).join(',');
function makeDt() {
  return new DataTransfer();
}
function fireDrag(source, target) {
  const dt = makeDt();
  source.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
  target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
  target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
  source.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: dt }));
  return dt;
}
__bench.check('initial-structure', 'format', () => ids(todo) === 't1,t2,t3' && ids(done) === 't4' && [...document.querySelectorAll('li')].every((li) => li.getAttribute('draggable') === 'true') || 'initial items wrong');
__bench.check('drag-t2-to-done-ul', 'accuracy', () => {
  const dt = fireDrag(document.querySelector('li[data-id="t2"]'), done);
  return dt.getData('text/plain') === 't2' && ids(done) === 't4,t2' && ids(todo) === 't1,t3' && document.getElementById('board-status').textContent.trim() === 'Moved t2 to done' || 'dnd to done failed: ' + ids(done) + ' / ' + document.getElementById('board-status').textContent;
});
__bench.check('unknown-drop-id-ignored', 'accuracy', () => {
  const beforeTodo = ids(todo), beforeDone = ids(done), beforeStatus = document.getElementById('board-status').textContent;
  const dt = makeDt(); dt.setData('text/plain', 'missing-999');
  try {
    done.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
  } catch (e) { return 'drop threw on unknown id: ' + e.message; }
  return ids(todo) === beforeTodo && ids(done) === beforeDone && document.getElementById('board-status').textContent === beforeStatus || 'unknown drop mutated board';
});
__bench.check('drag-back-to-todo-child', 'accuracy', () => {
  fireDrag(document.querySelector('li[data-id="t4"]'), document.querySelector('#todo-list li[data-id="t1"]') || todo);
  return ids(todo).split(',').includes('t4') && ids(todo).split(',').length === 3 && ids(done) === 't2' && document.getElementById('board-status').textContent.trim() === 'Moved t4 to todo' || 'dnd back to todo failed: ' + ids(todo) + '/' + ids(done);
});

__bench.finish();
})();

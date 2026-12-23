(async () => {


const ed = document.getElementById('editor');
const ub = document.getElementById('undo-btn');
const rb = document.getElementById('redo-btn');
const st = document.getElementById('history-status');
const type = (v) => { ed.value = v; ed.dispatchEvent(new Event('input', { bubbles: true })); };
const key = (k, opts = {}) => document.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...opts }));
__bench.check('initial-disabled', 'accuracy', () => ed.value === 'Hello' && ub.disabled === true && rb.disabled === true && st.textContent.trim() === 'undo:0 redo:0' || 'initial state wrong: ' + st.textContent);
__bench.check('commit-and-button-undo-redo', 'accuracy', () => {
  document.getElementById('append-world').click();
  const added = ed.value === 'Hello!' && !ub.disabled;
  ub.click();
  const undone = ed.value === 'Hello' && !rb.disabled;
  rb.click();
  return added && undone && ed.value === 'Hello!' || 'append/undo/redo failed: ' + ed.value;
});
__bench.check('keyboard-undo-redo-and-branch-clear', 'accuracy', () => {
  key('z', { ctrlKey: true });
  const u1 = ed.value === 'Hello';
  key('y', { ctrlKey: true });
  const r1 = ed.value === 'Hello!';
  key('z', { ctrlKey: true, shiftKey: true });
  const shiftZredid = ed.value === 'Hello!';
  key('z', { ctrlKey: true });
  key('z', { metaKey: true });
  const metaUndid = ed.value === 'Hello' || ed.value === '';
  // After two undos from 'Hello!' -> 'Hello' -> '' (initial state), typing a new branch clears redo
  const afterUndos = ed.value;
  type('Hello NEW');
  const cleared = rb.disabled === true;
  key('y', { ctrlKey: true });
  return u1 && r1 && shiftZredid && metaUndid && cleared && ed.value === 'Hello NEW' || 'branch redo clear failed: ' + afterUndos + ' -> ' + ed.value;
});
__bench.finish();
})();

(() => {
  const editor = document.getElementById('editor');
  const commit = document.getElementById('commit');
  const undo = document.getElementById('undo');
  const redo = document.getElementById('redo');
  const notice = document.getElementById('notice');
  const history = document.getElementById('history');
  const entries = () => [...(history?.querySelectorAll('li') ?? [])].map((item) => item.textContent.trim());
  const type = (value) => { editor.value = value; editor.dispatchEvent(new Event('input', { bubbles: true })); };

  __bench.check('elements', 'format', () => Boolean(editor && commit && undo && redo && notice && history) && commit.textContent.trim() === 'Commit' && undo.textContent.trim() === 'Undo' && redo.textContent.trim() === 'Redo' || 'undo/redo controls missing');
  __bench.check('initial-state', 'accuracy', () => editor.value === '' && entries().length === 0 && undo.disabled === true && redo.disabled === true || 'initial state wrong');
  __bench.check('first-commit', 'accuracy', () => {
    type('First');
    commit.click();
    return entries().join('|') === 'Edit 1: First' && undo.disabled === false && redo.disabled === true || `first commit wrong: ${entries()}`;
  });
  __bench.check('second-commit', 'accuracy', () => {
    type('Second');
    commit.click();
    return entries().join('|') === 'Edit 1: First|Edit 2: Second' && undo.disabled === false || `second commit wrong: ${entries()}`;
  });
  __bench.check('undo-restores-previous-text', 'accuracy', () => {
    undo.click();
    return entries().join('|') === 'Edit 1: First' && editor.value === 'First' && undo.disabled === false && redo.disabled === false || `undo one wrong: ${entries()} / ${editor.value}`;
  });
  __bench.check('undo-to-empty', 'accuracy', () => {
    undo.click();
    return entries().length === 0 && editor.value === '' && undo.disabled === true && redo.disabled === false || `undo to empty wrong: ${editor.value}`;
  });
  __bench.check('redo-replays-state', 'accuracy', () => {
    redo.click();
    const first = entries().join('|') === 'Edit 1: First' && editor.value === 'First' && redo.disabled === false;
    redo.click();
    const second = entries().join('|') === 'Edit 1: First|Edit 2: Second' && editor.value === 'Second' && redo.disabled === true && undo.disabled === false;
    return first && second || `redo wrong: ${entries()} / ${editor.value}`;
  });
  __bench.check('new-commit-clears-redo', 'accuracy', () => {
    undo.click();
    type('Third');
    commit.click();
    return entries().join('|') === 'Edit 1: First|Edit 2: Third' && editor.value === 'Third' && redo.disabled === true && undo.disabled === false || `branch commit wrong: ${entries()} redoDisabled=${redo.disabled}`;
  });
  __bench.check('unchanged-commit-notices', 'accuracy', () => {
    commit.click();
    return notice.textContent.trim() === 'No changes' && entries().length === 2 && editor.value === 'Third' || `no-change notice wrong: ${notice.textContent}`;
  });
  __bench.check('undo-after-no-change', 'accuracy', () => {
    undo.click();
    return entries().join('|') === 'Edit 1: First' && editor.value === 'First' && redo.disabled === false || `undo after no-change wrong: ${entries()}`;
  });
  __bench.finish();
})();

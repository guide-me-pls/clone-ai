export function applyDraft(current, patch) {
  return { ok: true, revision: current.revision + 1, text: patch.text };
}

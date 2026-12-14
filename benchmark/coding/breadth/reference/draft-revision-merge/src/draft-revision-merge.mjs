export function applyDraft(current, patch) {
  if (patch.base !== current.revision) return { ok: false, revision: current.revision };
  return { ok: true, revision: current.revision + 1, text: patch.text };
}

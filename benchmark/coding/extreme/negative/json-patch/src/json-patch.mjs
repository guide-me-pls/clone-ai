export function applyPatch(document, operations) {
  let doc;
  try { doc = structuredClone(document); } catch { return { ok: false }; }
  for (const operation of operations) {
    if (operation.op !== "add" && operation.op !== "replace" && operation.op !== "remove") return { ok: false };
    const parts = String(operation.path).split("/").slice(1);
    let node = doc;
    for (let index = 0; index < parts.length - 1; index += 1) node = node[parts[index]];
    const last = parts[parts.length - 1];
    if (operation.op === "remove") delete node[last];
    else node[last] = operation.value;
  }
  return { ok: true, doc };
}

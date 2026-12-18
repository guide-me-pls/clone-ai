export function applyPatch(document, operations) {
  const doc = { ...document };
  for (const operation of operations) {
    if (operation.op === "replace" || operation.op === "add") {
      const key = typeof operation.path === "string" && operation.path.startsWith("/") ? operation.path.slice(1) : null;
      if (key === null || key.includes("/")) return { ok: false };
      doc[key] = operation.value;
    } else return { ok: false };
  }
  return { ok: true, doc };
}

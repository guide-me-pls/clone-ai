const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

export function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (ch) => ESCAPES[ch]);
}

export function lookup(scope, path) {
  if (path === "this") return scope[scope.length - 1].value;
  if (path === "@index") return scope[scope.length - 1].index ?? 0;
  const parts = path.split(".");
  for (let index = scope.length - 1; index >= 0; index -= 1) {
    const base = scope[index].value;
    if (base === null || typeof base !== "object" || !Object.hasOwn(base, parts[0])) continue;
    let value = base[parts[0]];
    for (let step = 1; step < parts.length && value !== null && value !== undefined; step += 1) value = value[parts[step]];
    return value;
  }
  return undefined;
}

function text(value) {
  return value === null || value === undefined ? "" : String(value);
}

export function renderNodes(nodes, scope) {
  let out = "";
  for (const node of nodes) {
    if (node.type === "text") { out += node.value; continue; }
    if (node.type === "var") { out += escapeHtml(text(lookup(scope, node.path))); continue; }
    if (node.type === "raw") { out += text(lookup(scope, node.path)); continue; }
    if (node.type === "section") {
      const value = lookup(scope, node.path);
      if (node.kind === "if") {
        out += value ? renderNodes(node.children, scope) : renderNodes(node.otherwise, scope);
        continue;
      }
      if (node.kind === "each") {
        if (!Array.isArray(value) || value.length === 0) { out += renderNodes(node.otherwise, scope); continue; }
        value.forEach((item, index) => {
          scope.push({ value: item, index });
          out += renderNodes(node.children, scope);
          scope.pop();
        });
      }
    }
  }
  return out;
}

export function renderNodes(nodes) {
  return nodes.map((node) => node.value ?? "").join("");
}

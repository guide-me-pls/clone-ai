export function tokenize(template) {
  const tokens = [];
  let index = 0;
  while (index < template.length) {
    const open = template.indexOf("{{", index);
    if (open === -1) { tokens.push({ type: "text", value: template.slice(index) }); break; }
    if (open > index) tokens.push({ type: "text", value: template.slice(index, open) });
    if (template.startsWith("{{{", open)) {
      const close = template.indexOf("}}}", open + 3);
      if (close === -1) { tokens.push({ type: "text", value: template.slice(open) }); break; }
      tokens.push({ type: "raw", path: template.slice(open + 3, close).trim() });
      index = close + 3;
      continue;
    }
    const close = template.indexOf("}}", open + 2);
    if (close === -1) { tokens.push({ type: "text", value: template.slice(open) }); break; }
    const body = template.slice(open + 2, close).trim();
    index = close + 2;
    if (body.startsWith("!")) continue;
    if (body === "else") { tokens.push({ type: "else" }); continue; }
    if (body.startsWith("#")) {
      const parts = body.slice(1).trim().split(/\s+/);
      tokens.push({ type: "open", kind: parts[0], path: parts.slice(1).join(" ") });
      continue;
    }
    if (body.startsWith("/")) { tokens.push({ type: "close" }); continue; }
    tokens.push({ type: "var", path: body });
  }
  return tokens;
}

export function parse(template) {
  const root = { type: "root", children: [] };
  const stack = [root];
  for (const token of tokenize(template)) {
    const current = stack[stack.length - 1];
    if (token.type === "text" || token.type === "var" || token.type === "raw") {
      if (current.type === "section" && current.inElse) current.otherwise.push(token);
      else current.children.push(token);
      continue;
    }
    if (token.type === "open") {
      const section = { type: "section", kind: token.kind, path: token.path, children: [], otherwise: [], inElse: false };
      if (current.type === "section" && current.inElse) current.otherwise.push(section);
      else current.children.push(section);
      stack.push(section);
      continue;
    }
    if (token.type === "else") {
      if (current.type === "section") current.inElse = true;
      continue;
    }
    if (stack.length > 1) stack.pop();
  }
  return root;
}

export function evaluate(text) {
  const source = String(text);
  const tokens = [];
  let index = 0;
  const digit = (c) => c >= "0" && c <= "9";
  while (index < source.length) {
    const c = source[index];
    if (/\s/.test(c)) { index += 1; continue; }
    if (digit(c) || (c === "." && digit(source[index + 1] ?? ""))) {
      let end = index;
      let dot = false;
      while (end < source.length && (digit(source[end]) || (source[end] === "." && !dot))) {
        if (source[end] === ".") dot = true;
        end += 1;
      }
      const raw = source.slice(index, end);
      if (raw === ".") return null;
      tokens.push({ kind: "number", value: Number(raw) });
      index = end;
      continue;
    }
    if ("+-*/^()".includes(c)) { tokens.push({ kind: "op", value: c }); index += 1; continue; }
    return null;
  }
  let position = 0;
  const peek = () => tokens[position];
  const primary = () => {
    const token = peek();
    if (token === undefined) return null;
    if (token.kind === "number") { position += 1; return token.value; }
    if (token.value === "(") {
      position += 1;
      const inner = expression();
      if (inner === null || peek()?.value !== ")") return null;
      position += 1;
      return inner;
    }
    return null;
  };
  const power = () => {
    const base = primary();
    if (base === null) return null;
    if (peek()?.value === "^") {
      position += 1;
      const exponent = unary();
      if (exponent === null) return null;
      return base ** exponent;
    }
    return base;
  };
  const unary = () => {
    if (peek()?.value === "-") { position += 1; const value = unary(); return value === null ? null : -value; }
    if (peek()?.value === "+") { position += 1; return unary(); }
    return power();
  };
  const term = () => {
    let value = unary();
    if (value === null) return null;
    while (peek()?.value === "*" || peek()?.value === "/") {
      const op = tokens[position++].value;
      const right = unary();
      if (right === null) return null;
      if (op === "/" && right === 0) return null;
      value = op === "*" ? value * right : value / right;
    }
    return value;
  };
  const expression = () => {
    let value = term();
    if (value === null) return null;
    while (peek()?.value === "+" || peek()?.value === "-") {
      const op = tokens[position++].value;
      const right = term();
      if (right === null) return null;
      value = op === "+" ? value + right : value - right;
    }
    return value;
  };
  if (tokens.length === 0) return null;
  const result = expression();
  if (result === null || position !== tokens.length || !Number.isFinite(result)) return null;
  return result;
}

function parseVersion(text) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(text);
  return match === null ? null : [+match[1], +match[2], +match[3]];
}
function compare(left, right) {
  for (let index = 0; index < 3; index += 1) if (left[index] !== right[index]) return left[index] < right[index] ? -1 : 1;
  return 0;
}
export function satisfies(version, range) {
  const candidate = parseVersion(version);
  if (candidate === null) return false;
  return range.split("||").some((set) => set.trim().split(/\s+/).every((token) => {
    let match;
    if (token === "*" || token === "x") return true;
    if ((match = /^\^(\d+)\.(\d+)\.(\d+)$/.exec(token)) !== null) {
      const base = [+match[1], +match[2], +match[3]];
      const upper = base[0] > 0 ? [base[0] + 1, 0, 0] : base[1] > 0 ? [0, base[1] + 1, 0] : [0, 0, base[2] + 1];
      return compare(candidate, base) >= 0 && compare(candidate, upper) < 0;
    }
    if ((match = /^~(\d+)\.(\d+)\.(\d+)$/.exec(token)) !== null) {
      const base = [+match[1], +match[2], +match[3]];
      return compare(candidate, base) >= 0 && compare(candidate, [base[0], base[1] + 1, 0]) < 0;
    }
    if ((match = /^(>=|<=|>|<|=)?(\d+)\.(\d+)\.(\d+)$/.exec(token)) !== null) {
      const target = [+match[2], +match[3], +match[4]];
      const order = compare(candidate, target);
      const op = match[1] ?? "=";
      return op === ">=" ? order >= 0 : op === ">" ? order > 0 : op === "<=" ? order <= 0 : op === "<" ? order < 0 : order === 0;
    }
    return false;
  }));
}

function parseVersion(text) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(text).trim());
  if (match === null) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), prerelease: match[4] ? match[4].split(".") : [] };
}

function comparePrerelease(left, right) {
  if (left.length === 0 && right.length === 0) return 0;
  if (left.length === 0) return 1;
  if (right.length === 0) return -1;
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    if (index >= left.length) return -1;
    if (index >= right.length) return 1;
    const a = left[index];
    const b = right[index];
    const aNumeric = /^\d+$/.test(a);
    const bNumeric = /^\d+$/.test(b);
    if (aNumeric && bNumeric) {
      if (Number(a) !== Number(b)) return Number(a) < Number(b) ? -1 : 1;
    } else if (aNumeric) return -1;
    else if (bNumeric) return 1;
    else if (a !== b) return a < b ? -1 : 1;
  }
  return 0;
}

function compare(left, right) {
  return (left.major - right.major) || (left.minor - right.minor) || (left.patch - right.patch) || comparePrerelease(left.prerelease, right.prerelease);
}

function version(major, minor, patch, prerelease = []) {
  return { major, minor, patch, prerelease };
}

function expand(token) {
  if (token === "*" || token === "x") return { comparators: [], prerelease: [] };
  let match;
  if ((match = /^\^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?$/.exec(token)) !== null) {
    const [major, minor, patch] = [Number(match[1]), Number(match[2]), Number(match[3])];
    const lower = version(major, minor, patch, match[4] ? match[4].slice(1).split(".") : []);
    const upper = major > 0 ? version(major + 1, 0, 0) : minor > 0 ? version(0, minor + 1, 0) : version(0, 0, patch + 1);
    return { comparators: [{ op: ">=", target: lower }, { op: "<", target: upper }], prerelease: [lower] };
  }
  if ((match = /^~(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?$/.exec(token)) !== null) {
    const [major, minor, patch] = [Number(match[1]), Number(match[2]), Number(match[3])];
    const lower = version(major, minor, patch, match[4] ? match[4].slice(1).split(".") : []);
    return { comparators: [{ op: ">=", target: lower }, { op: "<", target: version(major, minor + 1, 0) }], prerelease: [lower] };
  }
  if ((match = /^(\d+)\.x$/.exec(token)) !== null) {
    const major = Number(match[1]);
    return { comparators: [{ op: ">=", target: version(major, 0, 0) }, { op: "<", target: version(major + 1, 0, 0) }], prerelease: [] };
  }
  if ((match = /^(\d+)\.(\d+)\.x$/.exec(token)) !== null) {
    const [major, minor] = [Number(match[1]), Number(match[2])];
    return { comparators: [{ op: ">=", target: version(major, minor, 0) }, { op: "<", target: version(major, minor + 1, 0) }], prerelease: [] };
  }
  if ((match = /^(>=|<=|>|<|=)?(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?$/.exec(token)) !== null) {
    const target = version(Number(match[2]), Number(match[3]), Number(match[4]), match[5] ? match[5].slice(1).split(".") : []);
    return { comparators: [{ op: match[1] ?? "=", target }], prerelease: target.prerelease.length > 0 ? [target] : [] };
  }
  return null;
}

function matches(comparator, candidate) {
  const order = compare(candidate, comparator.target);
  if (comparator.op === ">=") return order >= 0;
  if (comparator.op === ">") return order > 0;
  if (comparator.op === "<=") return order <= 0;
  if (comparator.op === "<") return order < 0;
  return order === 0;
}

export function satisfies(candidateText, rangeText) {
  const candidate = parseVersion(candidateText);
  if (candidate === null) return false;
  const sets = String(rangeText).split("||").map((set) => set.trim());
  return sets.some((set) => {
    const tokens = set.length === 0 ? ["*"] : set.split(/\s+/);
    const expanded = tokens.map(expand);
    if (expanded.some((entry) => entry === null)) return false;
    const comparators = expanded.flatMap((entry) => entry.comparators);
    const prereleaseTargets = expanded.flatMap((entry) => entry.prerelease);
    if (candidate.prerelease.length > 0) {
      const allowed = prereleaseTargets.some((target) => target.major === candidate.major && target.minor === candidate.minor && target.patch === candidate.patch);
      if (!allowed) return false;
    }
    return comparators.every((comparator) => matches(comparator, candidate));
  });
}

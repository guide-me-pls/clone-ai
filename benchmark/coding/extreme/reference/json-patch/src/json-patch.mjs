function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function deepEqual(left, right) {
  if (left === right) return true;
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object") return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  if (Array.isArray(left)) return left.length === right.length && left.every((item, index) => deepEqual(item, right[index]));
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => Object.hasOwn(right, key) && deepEqual(left[key], right[key]));
}

function parsePointer(pointer) {
  if (typeof pointer !== "string") return null;
  if (pointer === "") return [];
  if (!pointer.startsWith("/")) return null;
  return pointer.slice(1).split("/").map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"));
}

const indexPattern = /^(0|[1-9]\d*)$/;

function getAt(document, tokens) {
  let node = document;
  for (const token of tokens) {
    if (Array.isArray(node)) {
      if (!indexPattern.test(token) || Number(token) >= node.length) return { found: false };
      node = node[Number(token)];
    } else if (node !== null && typeof node === "object") {
      if (!Object.hasOwn(node, token)) return { found: false };
      node = node[token];
    } else return { found: false };
  }
  return { found: true, value: node };
}

function parentOf(document, tokens) {
  let node = document;
  for (let index = 0; index < tokens.length - 1; index += 1) {
    const token = tokens[index];
    if (Array.isArray(node)) {
      if (!indexPattern.test(token) || Number(token) >= node.length) return null;
      node = node[Number(token)];
    } else if (node !== null && typeof node === "object") {
      if (!Object.hasOwn(node, token)) return null;
      node = node[token];
    } else return null;
  }
  return [node, tokens[tokens.length - 1]];
}

function addAt(document, tokens, value) {
  if (tokens.length === 0) return { ok: true, document: clone(value) };
  const parent = parentOf(document, tokens);
  if (parent === null) return { ok: false };
  const [holder, key] = parent;
  if (Array.isArray(holder)) {
    if (key === "-") { holder.push(clone(value)); return { ok: true, document }; }
    if (!indexPattern.test(key) || Number(key) > holder.length) return { ok: false };
    holder.splice(Number(key), 0, clone(value));
    return { ok: true, document };
  }
  if (holder !== null && typeof holder === "object") { holder[key] = clone(value); return { ok: true, document }; }
  return { ok: false };
}

export function applyPatch(document, operations) {
  if (!Array.isArray(operations)) return { ok: false };
  let working = clone(document);
  for (const operation of operations) {
    if (operation === null || typeof operation !== "object") return { ok: false };
    const tokens = parsePointer(operation.path);
    if (tokens === null) return { ok: false };
    if (operation.op === "test") {
      const found = getAt(working, tokens);
      if (!found.found || !deepEqual(found.value, operation.value)) return { ok: false };
      continue;
    }
    if (operation.op === "add") {
      const added = addAt(working, tokens, operation.value);
      if (!added.ok) return { ok: false };
      working = added.document;
      continue;
    }
    if (operation.op === "remove" || operation.op === "replace") {
      if (tokens.length === 0) {
        if (operation.op !== "replace") return { ok: false };
        working = clone(operation.value);
        continue;
      }
      const parent = parentOf(working, tokens);
      if (parent === null) return { ok: false };
      const [holder, key] = parent;
      if (Array.isArray(holder)) {
        if (!indexPattern.test(key) || Number(key) >= holder.length) return { ok: false };
        if (operation.op === "remove") holder.splice(Number(key), 1);
        else holder[Number(key)] = clone(operation.value);
        continue;
      }
      if (holder !== null && typeof holder === "object" && Object.hasOwn(holder, key)) {
        if (operation.op === "remove") delete holder[key];
        else holder[key] = clone(operation.value);
        continue;
      }
      return { ok: false };
    }
    if (operation.op === "move" || operation.op === "copy") {
      const from = parsePointer(operation.from);
      if (from === null) return { ok: false };
      const source = getAt(working, from);
      if (!source.found) return { ok: false };
      const value = clone(source.value);
      if (operation.op === "move") {
        if (from.length === 0) return { ok: false };
        const fromParent = parentOf(working, from);
        if (fromParent === null) return { ok: false };
        const [sourceHolder, sourceKey] = fromParent;
        if (Array.isArray(sourceHolder)) {
          if (!indexPattern.test(sourceKey) || Number(sourceKey) >= sourceHolder.length) return { ok: false };
          sourceHolder.splice(Number(sourceKey), 1);
        } else delete sourceHolder[sourceKey];
      }
      const added = addAt(working, tokens, value);
      if (!added.ok) return { ok: false };
      working = added.document;
      continue;
    }
    return { ok: false };
  }
  return { ok: true, doc: working };
}

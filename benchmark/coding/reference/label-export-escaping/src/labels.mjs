const escapes = { "\\": "\\\\", "\n": "\\n", "\r": "\\r", "=": "\\=" };

export function emitLabels(pairs) {
  const escape = (text) => text.replace(/[\\\n\r=]/g, (character) => escapes[character]);
  return pairs.map(([key, value]) => escape(key) + "=" + escape(value)).join("\n");
}

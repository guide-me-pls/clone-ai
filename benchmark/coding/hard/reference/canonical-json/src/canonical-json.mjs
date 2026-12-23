export function canonicalJson(value) {
  const encode = (input) => {
    if (input === null) return "null";
    const type = typeof input;
    if (type === "number") return Number.isFinite(input) ? JSON.stringify(input === 0 ? 0 : input) : "null";
    if (type === "boolean") return input ? "true" : "false";
    if (type === "string") return JSON.stringify(input);
    if (Array.isArray(input)) return `[${input.map((item) => encode(item) ?? "null").join(",")}]`;
    if (type === "object") {
      const parts = [];
      for (const key of Object.keys(input).sort()) {
        const encoded = encode(input[key]);
        if (encoded !== undefined) parts.push(`${JSON.stringify(key)}:${encoded}`);
      }
      return `{${parts.join(",")}}`;
    }
    return undefined;
  };
  return encode(value) ?? "null";
}

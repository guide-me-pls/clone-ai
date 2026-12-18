export function parseCsv(text) {
  if (typeof text !== "string") return null;
  const input = text.startsWith("\uFEFF") ? text.slice(1) : text;
  if (input === "") return [];
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  let index = 0;
  while (index < input.length) {
    const ch = input[index];
    if (quoted) {
      if (ch === '"') {
        if (input[index + 1] === '"') { field += '"'; index += 2; continue; }
        quoted = false;
        index += 1;
        continue;
      }
      field += ch;
      index += 1;
      continue;
    }
    if (ch === '"' && field === "") { quoted = true; index += 1; continue; }
    if (ch === ",") { row.push(field); field = ""; index += 1; continue; }
    if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && input[index + 1] === "\n") index += 1;
      row.push(field);
      field = "";
      rows.push(row);
      row = [];
      index += 1;
      continue;
    }
    field += ch;
    index += 1;
  }
  if (quoted) return null;
  if (field.length > 0 || row.length > 0) { row.push(field); rows.push(row); }
  return rows;
}

export function parseRecord(text) {
  const fields = [];
  let index = 0;
  for (;;) {
    let field = "";
    if (text[index] === '"') {
      index += 1;
      for (;;) {
        if (index === text.length) throw new Error("invalid CSV");
        const character = text[index++];
        if (character !== '"') field += character;
        else if (text[index] === '"') {
          field += '"';
          index += 1;
        } else break;
      }
    } else {
      while (index < text.length && text[index] !== ",") {
        const character = text[index++];
        if (character === '"') throw new Error("invalid CSV");
        field += character;
      }
    }
    fields.push(field);
    if (index === text.length) return fields;
    if (text[index++] !== ",") throw new Error("invalid CSV");
  }
}

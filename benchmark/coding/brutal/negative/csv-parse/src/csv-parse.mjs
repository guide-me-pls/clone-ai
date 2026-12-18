export function parseCsv(text) {
  if (typeof text !== "string") return null;
  const input = text.replace(/^\uFEFF/, "");
  if (input === "") return [];
  return input.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n").map((line) => line.split(",").map((field) => field.replace(/^"|"$/g, "")));
}

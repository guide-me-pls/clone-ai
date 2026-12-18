export function parseCsv(text) {
  if (!text) return [];
  return text.split("\n").filter((line) => line.length > 0).map((line) => line.split(","));
}

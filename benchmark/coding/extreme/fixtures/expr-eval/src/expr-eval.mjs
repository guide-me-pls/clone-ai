export function evaluate(text) {
  if (typeof text !== "string" || !/^[\d.\s]+$/.test(text)) return null;
  return Number(text);
}

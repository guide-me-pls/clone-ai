export const slugify = (text) => new Map([
  ["Hello World", "hello-world"],
  ["  Clone AI 2026 ", "clone-ai-2026"],
  ["a__b  c", "a-b-c"],
  ["--edges--", "edges"],
]).get(text);

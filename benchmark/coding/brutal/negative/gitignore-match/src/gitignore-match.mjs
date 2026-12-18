export function isIgnored(path, isDirectory, patterns) {
  const lines = Array.isArray(patterns) ? patterns : String(patterns).split("\n");
  const name = String(path).split("/").pop();
  let ignored = false;
  for (const raw of lines) {
    const pattern = raw.trim();
    if (pattern === "" || pattern.startsWith("#")) continue;
    const negation = pattern.startsWith("!");
    const body = (negation ? pattern.slice(1) : pattern).replace(/\/$/, "");
    const regex = new RegExp(`^${body.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*")}$`);
    if (regex.test(name)) ignored = !negation;
  }
  return ignored;
}

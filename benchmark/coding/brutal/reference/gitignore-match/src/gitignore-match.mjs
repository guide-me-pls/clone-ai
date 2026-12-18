function globToRegex(glob) {
  let out = "";
  for (let index = 0; index < glob.length; index += 1) {
    const ch = glob[index];
    if (ch === "*") {
      if (glob[index + 1] === "*") {
        out += ".*";
        index += 1;
        if (glob[index + 1] === "/") index += 1;
      } else out += "[^/]*";
    } else if (ch === "?") out += "[^/]";
    else if ("\\^$+?.()|{}[]".includes(ch)) out += `\\${ch}`;
    else out += ch;
  }
  return out;
}

export function isIgnored(path, isDirectory, patterns) {
  const lines = Array.isArray(patterns) ? patterns : String(patterns).split("\n");
  const clean = String(path).replace(/^\.\//, "");
  const probe = isDirectory ? `${clean}/` : clean;
  let ignored = false;
  for (const raw of lines) {
    let pattern = raw.trim();
    if (pattern === "" || pattern.startsWith("#")) continue;
    let negate = false;
    if (pattern.startsWith("!")) { negate = true; pattern = pattern.slice(1); }
    let dirOnly = false;
    if (pattern.endsWith("/")) { dirOnly = true; pattern = pattern.slice(0, -1); }
    if (pattern === "") continue;
    const anchored = pattern.startsWith("/") || pattern.includes("/");
    if (pattern.startsWith("/")) pattern = pattern.slice(1);
    const body = globToRegex(pattern);
    const regex = anchored
      ? new RegExp(`^${body}${dirOnly ? "/" : "$"}`)
      : new RegExp(`(^|/)${body}${dirOnly ? "/" : "($|/)"}`);
    if (regex.test(probe)) ignored = !negate;
  }
  return ignored;
}

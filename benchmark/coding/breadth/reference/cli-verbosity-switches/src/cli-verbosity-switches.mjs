export function parse(args) {
  let verbose = false;
  let endOptions = false;
  const positionals = [];
  for (const arg of args) {
    if (!endOptions && arg === '--') endOptions = true;
    else if (!endOptions && (arg === '--verbose' || arg === '--quiet')) verbose = arg === '--verbose';
    else positionals.push(arg);
  }
  return { verbose, positionals };
}

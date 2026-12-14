export function parse(args) {
  return { verbose: args.includes('--verbose'), positionals: args.filter(arg => arg !== '--verbose') };
}

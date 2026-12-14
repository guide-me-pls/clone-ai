export function render(template, values) {
  return template.replace(/\{\{([a-z][a-z0-9_]*)\}\}/g, (match, key) => Object.hasOwn(values, key) ? String(values[key]) : match);
}

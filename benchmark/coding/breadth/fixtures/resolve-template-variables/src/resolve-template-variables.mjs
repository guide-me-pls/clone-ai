export function render(template, values) {
  for (const [key, value] of Object.entries(values)) template = template.replace(`{{${key}}}`, String(value));
  return template;
}

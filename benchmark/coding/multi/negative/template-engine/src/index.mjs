export function render(template, context) {
  return String(template).replace(/\{\{([^#/!}][^}]*)\}\}/g, (_match, key) => {
    const value = key.trim().split(".").reduce((acc, part) => (acc === null || acc === undefined ? undefined : acc[part]), context);
    return value === null || value === undefined ? "" : String(value);
  });
}

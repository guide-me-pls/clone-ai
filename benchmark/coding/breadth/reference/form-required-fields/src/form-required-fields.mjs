export function validate(values, requiredFields) {
  return requiredFields.filter(field => {
    const value = values[field];
    return !Object.hasOwn(values, field) || value == null || (typeof value === 'string' && value.trim() === '');
  });
}

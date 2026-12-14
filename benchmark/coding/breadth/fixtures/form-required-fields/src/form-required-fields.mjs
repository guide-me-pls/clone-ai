export function validate(values, requiredFields) {
  return requiredFields.filter(field => !values[field]);
}

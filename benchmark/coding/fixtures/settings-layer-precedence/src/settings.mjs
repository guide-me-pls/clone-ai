export function resolveSettings(defaults, file = {}, overrides = {}) {
  return { ...defaults, ...file, ...overrides };
}

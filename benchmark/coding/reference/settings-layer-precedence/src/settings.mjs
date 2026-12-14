export function resolveSettings(defaults, file = {}, overrides = {}) {
  const merged = { ...defaults, ...file, ...overrides };
  if (Object.hasOwn(merged, "reports")) merged.reports = { ...defaults.reports, ...file.reports, ...overrides.reports };
  return merged;
}

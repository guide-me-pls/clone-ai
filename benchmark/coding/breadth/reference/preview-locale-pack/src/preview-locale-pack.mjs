export function label(packs, locale, key) {
  for (const name of new Set([locale, locale.split('-')[0], 'en'])) {
    if (Object.hasOwn(packs, name) && Object.hasOwn(packs[name], key)) return packs[name][key];
  }
  return key;
}

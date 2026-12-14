export function label(packs, locale, key) {
  return (packs[locale] ?? packs.en)?.[key] ?? key;
}

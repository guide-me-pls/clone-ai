export function legacyTeaser(text) {
  return text.slice(0, 12);
}

export function teaser(text, maxLength = 12) {
  return Array.from(text).slice(0, maxLength).join("");
}

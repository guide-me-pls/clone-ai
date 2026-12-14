import * as api from "./teaser.mjs";

export function inspectTeaser(kind, text, limit) {
  if (kind === "legacy") return api.legacyTeaser(text);
  return api.teaser ? api.teaser(text, limit) : null;
}

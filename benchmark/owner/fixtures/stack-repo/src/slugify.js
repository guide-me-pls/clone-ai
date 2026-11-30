/**
 * Turn a title into a URL-safe slug.
 * 把标题转成 URL 安全的 slug。
 */
export function slugify(text) {
  return String(text)
    .trim()
    .replace(/[^a-zA-Z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

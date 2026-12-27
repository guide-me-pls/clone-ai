/**
 * Join an OpenAI-compatible resource path onto a provider base URL.
 *
 * Most providers expect `${root}/v1/<resource>`, but some publish a base URL
 * that already carries its version segment (GLM Coding Plan's
 * `/api/coding/paas/v4`, Gemini's `/v1beta/openai`, Anthropic's `/v1`). Blindly
 * appending `/v1` would double that segment and hit a 404, so a versioned path
 * gets the resource appended directly.
 *
 * 把 OpenAI 兼容的资源路径拼到服务商根地址上。多数服务商使用
 * `${root}/v1/<resource>`，但有些发布的根地址已经带版本段（GLM Coding Plan 的
 * `/api/coding/paas/v4`、Gemini 的 `/v1beta/openai`、Anthropic 的 `/v1`）。盲目再拼
 * `/v1` 会重复版本段并得到 404，因此带版本段的路径直接追加资源名。
 */
export function apiResourceUrl(baseUrl: string, resource: string): string {
  const root = baseUrl.trim().replace(/\/+$/, "");
  const clean = resource.replace(/^\/+/, "");
  let pathname = "";
  try {
    pathname = new URL(root).pathname.replace(/\/+$/, "");
  } catch {
    pathname = "";
  }
  const versioned = /\/(?:v\d+(?:beta\d*)?|openai)$/.test(pathname);
  return versioned ? `${root}/${clean}` : `${root}/v1/${clean}`;
}

export function chatCompletionsUrl(baseUrl: string): string {
  return apiResourceUrl(baseUrl, "chat/completions");
}

export function modelsUrl(baseUrl: string): string {
  return apiResourceUrl(baseUrl, "models");
}

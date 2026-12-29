/**
 * Local secret redaction for text sent to a model provider.
 *
 * The audit already redacts what it persists, but outbound requests were sent
 * as-is: a tool result that read a `.env` file or a command that printed a
 * token could reach the provider. This module removes credentials and other
 * sensitive values before the request leaves the machine, while local tools
 * keep the real data they need to work on.
 *
 * 发往模型 Provider 之前的本地密钥脱敏。
 *
 * 审计写入磁盘时已经脱敏，但此前发往外部的请求仍按原样发送：工具读取的 `.env`
 * 或打印出 token 的命令结果可能抵达 Provider。本模块在请求离开本机前移除凭据和
 * 其他敏感值，同时本地工具仍保留工作所需的真实数据。
 */

const SECRET_KEY_NAME = "(?:api[_-]?key|access[_-]?key|secret[_-]?key|private[_-]?key|client[_-]?secret|api[_-]?token|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|session[_-]?token|token|secret|password|passwd|authorization|credential|credentials|cookie|set-cookie|connection[_-]?string|database[_-]?url|dsn|passphrase)";
const SECRET_KEY = new RegExp(`^${SECRET_KEY_NAME}$`, "i");
const QUOTED_JSON_SECRET = new RegExp(`"(${SECRET_KEY_NAME})"\\s*:\\s*"(?:\\\\.|[^"\\\\])*"`, "gi");
const ASSIGNED_SECRET = new RegExp(
  `\\b(${SECRET_KEY_NAME})\\b\\s*[:=]\\s*("(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|[^\\s"',}\\]]+)`,
  "gi",
);
const ENV_LINE_SECRET = /\b([A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH)[A-Z0-9_]*)\s*=\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s#]+)/g;
const URL_USERINFO = /\b([a-z][a-z0-9+.-]*:\/\/[^:\s/@]+:)[^@\s/]+@/gi;
const URL_QUERY_SECRET = /([?&](?:access_token|refresh_token|id_token|token|api[_-]?key|apikey|key|secret|password|passwd|signature|sig)=)[^&\s#"']+/gi;

function redactSecretText(value: string): string {
  return value
    .replace(/-----BEGIN [^-]+ PRIVATE KEY-----[\s\S]*?-----END [^-]+ PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]")
    .replace(/\b(?:sk|rk)-[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_TOKEN]")
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, "[REDACTED_TOKEN]")
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[REDACTED_TOKEN]")
    .replace(/\bglpat-[A-Za-z0-9_-]{10,}\b/g, "[REDACTED_TOKEN]")
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "[REDACTED_TOKEN]")
    .replace(/\bAIza[0-9A-Za-z_-]{30,}\b/g, "[REDACTED_TOKEN]")
    .replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, "[REDACTED_TOKEN]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_TOKEN]")
    .replace(/\b(?:npm|pypi|hf)_[A-Za-z0-9_-]{20,}\b/g, "[REDACTED_TOKEN]")
    .replace(/\bage-secret-key-[a-z0-9-]{16,}\b/gi, "[REDACTED_TOKEN]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*\b/gi, "Bearer [REDACTED]")
    .replace(/\bBasic\s+[A-Za-z0-9+/]{12,}={0,2}\b/gi, "Basic [REDACTED]")
    .replace(/\b(?:set-cookie|cookie)\s*:\s*[^\n]+/gi, (match) => match.replace(/=\s*[^;,\n]+/g, "=[REDACTED]"))
    .replace(URL_USERINFO, "$1[REDACTED]@")
    .replace(URL_QUERY_SECRET, "$1[REDACTED]")
    .replace(QUOTED_JSON_SECRET, '"$1":"[REDACTED]"')
    .replace(ASSIGNED_SECRET, (match, key: string, assigned: string) => {
      if (/^\[REDACTED\]$/u.test(assigned)) return match;
      if (!secretAssignmentValue(assigned)) return match;
      return `${key}=[REDACTED]`;
    })
    .replace(ENV_LINE_SECRET, (match, key: string, assigned: string) => (
      /^["']?\[REDACTED\]/.test(assigned) ? match : `${key}=[REDACTED]`
    ));
}

function secretAssignmentValue(raw: string): boolean {
  if (/^["']/u.test(raw)) return true;
  const trimmed = raw.replace(/[.,;:)\]}]+$/u, "");
  if (trimmed.length === 0 || /^\[REDACTED\]$/u.test(trimmed)) return false;
  if (/^(?:Bearer|Basic)$/i.test(trimmed)) return false;
  if (/[()]/u.test(trimmed)) return false;
  if (/^(?:process\.env|os\.environ|os\.getenv|env\.|config\.|\$)/i.test(trimmed)) return false;
  return true;
}

function matchingJsonBrace(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const character = text[index]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === "\"") inString = false;
      continue;
    }
    if (character === "\"") {
      inString = true;
    } else if (character === "{") {
      depth += 1;
    } else if (character === "}") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function redactJsonValue(value: unknown): unknown {
  if (typeof value === "string") return redactSecretText(value);
  if (Array.isArray(value)) return value.map(redactJsonValue);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [
      key,
      SECRET_KEY.test(key) ? "[REDACTED]" : redactJsonValue(entry),
    ]));
  }
  return value;
}

/**
 * Redact secrets inside parseable JSON objects while preserving their shape.
 * 在可解析的 JSON 对象内部脱敏并保留其结构。
 */
function redactJsonFragments(text: string): string {
  let output = "";
  let index = 0;
  while (index < text.length) {
    const start = text.indexOf("{", index);
    if (start === -1) {
      output += text.slice(index);
      break;
    }
    const end = matchingJsonBrace(text, start);
    if (end === -1) {
      output += text.slice(index);
      break;
    }
    try {
      const fragment = text.slice(start, end + 1);
      const parsed: unknown = JSON.parse(fragment);
      const redacted = redactJsonValue(parsed);
      const serialized = JSON.stringify(redacted);
      output += text.slice(index, start) + (serialized === JSON.stringify(parsed) ? fragment : serialized);
      index = end + 1;
    } catch {
      output += text.slice(index, start + 1);
      index = start + 1;
    }
  }
  return output;
}

/** Remove credentials and tokens before text is sent to a model provider. 在文本发送给模型 Provider 前移除凭据与令牌。 */
export function redactSecretsInText(value: string): string {
  if (typeof value !== "string" || value.length === 0) return "";
  return redactSecretText(redactJsonFragments(value));
}

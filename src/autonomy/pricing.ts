/**
 * Per-token USD pricing from the gateway model catalog, with a conservative fallback
 * so models that omit pricing can never bypass the budget as "free".
 * 来自网关模型目录的每 Token 美元单价；对未提供单价的模型使用保守兜底价，绝不当作免费放行。
 */

export interface ModelPricing {
  /** USD per input (non-cached) token. 每个未缓存输入 Token 的美元单价。 */
  inputPerToken: number;
  /** USD per output token. 每个输出 Token 的美元单价。 */
  outputPerToken: number;
  /** USD per cached input token (defaults to inputPerToken when not given). 每个缓存输入 Token 的美元单价（未给出时默认取 inputPerToken）。 */
  cachedInputPerToken: number;
}

export type PricingTable = Record<string, ModelPricing>;

// Conservative fallback per token: $2/M input, $10/M output (non-free upper bound for budget math).
// 兜底单价：每百万输入 $2、每百万输出 $10（用于预算估算的保守非零下界，避免未知模型显示为免费）。
const FALLBACK_INPUT_PER_TOKEN = 0.000002;
const FALLBACK_OUTPUT_PER_TOKEN = 0.00001;

function positiveNumber(value: unknown): number | undefined {
  const num = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(num) && num >= 0 ? num : undefined;
}

export function normalizePricingTable(models: unknown): PricingTable {
  const table: PricingTable = {};
  if (!Array.isArray(models)) return table;
  for (const entry of models) {
    if (entry === null || typeof entry !== "object") continue;
    const record = entry as { id?: unknown; pricing?: unknown };
    if (typeof record.id !== "string" || record.pricing === null || typeof record.pricing !== "object") continue;
    const p = record.pricing as Record<string, unknown>;
    const input = positiveNumber(p.prompt) ?? positiveNumber(p.input);
    const output = positiveNumber(p.completion) ?? positiveNumber(p.output);
    if (input === undefined || output === undefined || input <= 0) continue;
    const cached = positiveNumber(p.input_cache_read) ?? positiveNumber(p.cached_input) ?? input;
    table[record.id] = { inputPerToken: input, outputPerToken: output, cachedInputPerToken: cached };
  }
  return table;
}

/** Match an exact model id or suffix segment (Magpie often prefixes `my-provider/`). 匹配精确 id 或去掉网关前缀后的模型名。 */
export function lookupModelPricing(modelId: string | undefined, table: PricingTable): ModelPricing {
  if (modelId !== undefined && modelId.length > 0) {
    const direct = table[modelId];
    if (direct !== undefined) return direct;
    for (const [key, value] of Object.entries(table)) {
      if (modelId.endsWith(`/${key}`) || key.endsWith(`/${modelId}`)) return value;
    }
  }
  return { inputPerToken: FALLBACK_INPUT_PER_TOKEN, outputPerToken: FALLBACK_OUTPUT_PER_TOKEN, cachedInputPerToken: FALLBACK_INPUT_PER_TOKEN };
}

export function estimateTokenCostUsd(
  modelId: string | undefined,
  usage: { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number },
  table: PricingTable,
): number {
  const price = lookupModelPricing(modelId, table);
  const input = Math.max(0, usage.inputTokens ?? 0);
  const cached = Math.min(input, Math.max(0, usage.cachedInputTokens ?? 0));
  const fresh = Math.max(0, input - cached);
  const output = Math.max(0, usage.outputTokens ?? 0);
  const cost = fresh * price.inputPerToken + cached * price.cachedInputPerToken + output * price.outputPerToken;
  return Number.isFinite(cost) && cost >= 0 ? cost : 0;
}

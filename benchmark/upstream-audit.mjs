/**
 * Upstream model routing audit for Magpie benchmarks.
 *
 * Privacy rule: read ONLY the `t` (timestamp) and `served` (upstream label)
 * fields from usage.jsonl lines. Request/response bodies or other content
 * fields are never copied into returned rows.
 *
 * 上游模型渠道审计：只读取 `t` 与 `served` 字段，绝不复制请求/回复正文。
 */
import { readFile } from "node:fs/promises";

export function parseUsageWindow(text, startMs, endMs, requestTag) {
  const out = [];
  if (typeof text !== "string") return out;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let raw;
    try { raw = JSON.parse(line); } catch { continue; }
    if (raw === null || typeof raw !== "object" || typeof raw.t !== "string") continue;
    const at = Date.parse(raw.t);
    if (!Number.isFinite(at) || at < startMs || at > endMs) continue;
    if (requestTag !== undefined && raw.agent !== requestTag) continue;
    out.push({
      at,
      served: typeof raw.served === "string" && raw.served.length > 0 ? raw.served : "<unspecified>",
    });
  }
  return out.sort((a, b) => a.at - b.at);
}

export async function readMagpieUsageWindow(path, startMs, endMs, requestTag) {
  try {
    const text = await readFile(path, "utf8");
    return parseUsageWindow(text, startMs, endMs, requestTag);
  } catch {
    return [];
  }
}

export function summarizeUpstreamMix(rows) {
  const servedCounts = {};
  for (const row of rows) servedCounts[row.served] = (servedCounts[row.served] ?? 0) + 1;
  return { totalRequests: rows.length, servedCounts };
}

export function upstreamMixWarning(a, b) {
  if (a.totalRequests === 0 || b.totalRequests === 0) return "One or both runs recorded no upstream usage rows; backend parity could not be verified.";
  const keys = new Set([...Object.keys(a.servedCounts), ...Object.keys(b.servedCounts)]);
  let maxDelta = 0;
  const diffs = [];
  for (const key of keys) {
    const pa = (a.servedCounts[key] ?? 0) / a.totalRequests;
    const pb = (b.servedCounts[key] ?? 0) / b.totalRequests;
    const delta = Math.abs(pa - pb);
    if (delta > maxDelta) maxDelta = delta;
    if (delta >= 0.2) diffs.push(`${key}: ${(pa * 100).toFixed(0)}% vs ${(pb * 100).toFixed(0)}%`);
  }
  return maxDelta >= 0.2 ? `Upstream model routing drift detected (${diffs.join(", ")}); score deltas may reflect backend mix rather than agent changes.` : null;
}

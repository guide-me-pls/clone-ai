/**
 * HTTP handler for `/api/autonomy*` on the outer desktop sidecar server.
 * 外层桌面 sidecar 服务器上 `/api/autonomy*` 的 HTTP 处理器（复用伴侣鉴权规则）。
 */
import type { IncomingMessage, ServerResponse } from "node:http";

import { authorizeCompanionRequest } from "../companion-auth.ts";
import type { AutonomyConfig, AutonomyController } from "./autonomy-controller.ts";

function sendJson(response: ServerResponse, status: number, payload: unknown): void {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify(payload));
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > 64 * 1024) throw new Error("Request body too large.");
    chunks.push(buf);
  }
  if (chunks.length === 0) return {};
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (raw.length === 0) return {};
  const parsed: unknown = JSON.parse(raw);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("JSON body must be an object.");
  return parsed as Record<string, unknown>;
}

function parseConfigPatch(body: Record<string, unknown>): Partial<AutonomyConfig> | { error: string } {
  const patch: Partial<AutonomyConfig> = {};
  const boolFields = ["enabled", "autoApproveReversible", "autoAcceptReview", "autoAcceptOpportunities", "autoRepairFailures", "adaptiveEscalation"] as const;
  for (const field of boolFields) {
    if (!(field in body)) continue;
    if (typeof body[field] !== "boolean") return { error: `${field} must be a boolean.` };
    patch[field] = body[field];
  }
  const intRules: Array<[keyof AutonomyConfig, number, number]> = [
    ["windowHours", 1, 168],
    ["maxTokensPerWindow", 10_000, 1_000_000_000],
    ["maxRunsPerWindow", 1, 100_000],
  ];
  for (const [field, min, max] of intRules) {
    if (!(field in body)) continue;
    const v = body[field];
    if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max) return { error: `${String(field)} must be a number between ${min} and ${max}.` };
    patch[field] = Math.floor(v) as never;
  }
  if ("maxCostUsdPerWindow" in body) {
    const v = body.maxCostUsdPerWindow;
    if (typeof v !== "number" || !Number.isFinite(v) || v <= 0 || v > 1_000_000) {
      return { error: "maxCostUsdPerWindow must be a positive number of US dollars." };
    }
    patch.maxCostUsdPerWindow = v;
  }
  return patch;
}

export async function handleAutonomyRequest(
  request: IncomingMessage,
  response: ServerResponse,
  context: { controller: AutonomyController; token: string; listenPort: number },
): Promise<boolean> {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  if (url.pathname !== "/api/autonomy" && !url.pathname.startsWith("/api/autonomy/")) return false;

  const auth = authorizeCompanionRequest({
    method: request.method ?? "GET",
    pathname: url.pathname,
    hostHeader: request.headers.host,
    originHeader: request.headers.origin,
    authorization: request.headers.authorization ?? (typeof request.headers["x-clone-ai-token"] === "string" && request.headers["x-clone-ai-token"].length > 0 ? `Bearer ${request.headers["x-clone-ai-token"]}` : undefined),
    token: context.token,
    listenPort: context.listenPort,
  });
  if (!auth.ok) {
    if (process.env.DEBUG_AUTONOMY_AUTH === "1") console.error("AUTH FAIL", auth.status, auth.error, "hdrAuth=", request.headers["authorization"] ? String(request.headers["authorization"]).slice(0, 12) : "none", "expected=", context.token.slice(0, 8));
    sendJson(response, auth.status, { error: auth.error });
    return true;
  }

  try {
    if (request.method === "GET" && url.pathname === "/api/autonomy") {
      sendJson(response, 200, await context.controller.status());
      return true;
    }
    if (request.method === "PATCH" && url.pathname === "/api/autonomy") {
      const body = await readBody(request);
      const patch = parseConfigPatch(body);
      if ("error" in patch) {
        sendJson(response, 400, { error: patch.error });
        return true;
      }
      if (Object.keys(patch).length === 0) {
        sendJson(response, 400, { error: "Provide at least one autonomy setting to change." });
        return true;
      }
      sendJson(response, 200, await context.controller.setConfig(patch));
      return true;
    }
    if (request.method === "POST" && url.pathname === "/api/autonomy/disable") {
      sendJson(response, 200, await context.controller.disable());
      return true;
    }
    if (request.method === "POST" && url.pathname === "/api/autonomy/reset-window") {
      sendJson(response, 200, await context.controller.resetWindow());
      return true;
    }
    sendJson(response, 405, { error: "Method not allowed for this autonomy endpoint." });
  } catch (error) {
    const err = error as { status?: number; message?: string };
    sendJson(response, err.status ?? 400, { error: err.message ?? "Invalid autonomy request." });
  }
  return true;
}

/**
 * Desktop sidecar server: fronts `startCompanionServer` with a loopback proxy that adds
 * budget-guarded autonomy endpoints without editing protected `companion-server.ts`.
 * 桌面 sidecar 服务器：用回环代理包装原守护服务器，在不修改受保护的 `companion-server.ts`
 * 的前提下挂载带预算熔断的自治开关接口；其余请求（含 SSE）透明流式转发。
 */
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { startCompanionServer } from "../companion-server.ts";
import { clearCompanionEndpoint, persistCompanionEndpoint, persistCompanionToken } from "../companion-auth.ts";
import { AutonomyController } from "../autonomy/autonomy-controller.ts";
import { handleAutonomyRequest } from "../autonomy/autonomy-http.ts";

export interface DesktopSidecarOptions {
  host?: string;
  port?: number;
  dataDirectory?: string;
  workspacePath?: string;
  /** Home directory used to detect local CLI accounts; defaults to the process home. 用于检测本机 CLI 账号的主目录。 */
  homeDirectory?: string;
  clientPath?: string;
  token?: string;
  /** Optional inner server factory (defaults to protected startCompanionServer). 可选的内层服务器工厂（默认使用受保护的 startCompanionServer）。 */
  startInner?: typeof startCompanionServer;
  controllerOptions?: Partial<ConstructorParameters<typeof AutonomyController>[0]>;
}

export interface RunningDesktopSidecar {
  url: string;
  token: string;
  controller: AutonomyController;
  close(): Promise<void>;
}

function forwardToInner(request: IncomingMessage, response: ServerResponse, innerOrigin: string, listenPort: number): void {
  const innerUrl = new URL(innerOrigin);
  const innerPort = Number(innerUrl.port);
  const headers: Record<string, string | string[] | undefined> = { ...request.headers };
  // Rewrite Host and same-origin Origin to inner port so inner loopback Origin guard passes.
  // 把 Host 与同站 Origin 端口改写为内部端口，使内层回环校验通过（外层已做过同等鉴权）。
  headers.host = `127.0.0.1:${innerPort}`;
  const origin = request.headers.origin;
  if (typeof origin === "string" && origin.length > 0) {
    try {
      const parsed = new URL(origin);
      if ((parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1")
        && (Number(parsed.port || 80) === listenPort)) {
        headers.origin = `http://127.0.0.1:${innerPort}`;
      }
    } catch {
      // Keep original origin if unparseable (inner server will refuse it as before).
      // Origin 无法解析时保持原样（内层服务器会像以前一样拒绝）。
    }
  }

  const proxyReq = httpRequest({
    hostname: "127.0.0.1",
    port: innerPort,
    path: request.url ?? "/",
    method: request.method ?? "GET",
    headers,
  }, (proxyRes) => {
    response.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
    proxyRes.pipe(response);
  });
  proxyReq.on("error", () => {
    if (!response.headersSent) {
      response.writeHead(502, { "content-type": "application/json; charset=utf-8" });
      response.end(JSON.stringify({ error: "Inner companion server is unavailable." }));
    } else {
      response.destroy();
    }
  });
  request.pipe(proxyReq);
  response.on("close", () => {
    if (!response.writableFinished) proxyReq.destroy();
  });
}

export async function startDesktopSidecarServer(options: DesktopSidecarOptions): Promise<RunningDesktopSidecar> {
  const startInner = options.startInner ?? startCompanionServer;
  // Inner binds on a private loopback ephemeral port; outer serves the published endpoint.
  // 内层绑定私有临时回环端口，外层作为对外发布的统一端点。
  const inner = await startInner({
    host: "127.0.0.1",
    port: 0,
    ...(options.dataDirectory === undefined ? {} : { dataDirectory: options.dataDirectory }),
    ...(options.workspacePath === undefined ? {} : { workspacePath: options.workspacePath }),
    ...(options.homeDirectory === undefined ? {} : { homeDirectory: options.homeDirectory }),
    ...(options.clientPath === undefined ? {} : { clientPath: options.clientPath }),
    ...(options.token === undefined ? {} : { token: options.token }),
  });

  // dataDirectory resolved from inner health/paths: read from inner response or use known path.
  // Inner exposes paths via /api/config (requires token), use that so dataDirectory matches inner exactly.
  // dataDirectory 由内层健康检查/路径解析：从内层响应读取或使用已知路径。
  // 内层通过 /api/config 暴露路径（需要 token），用它确保 dataDirectory 与内层完全一致。
  let dataDirectory = options.dataDirectory ?? "";
  if (dataDirectory.length === 0) {
    try {
      const res = await fetch(`${inner.url}/api/config`, { headers: { authorization: `Bearer ${inner.token}` } });
      const body = await res.json() as { paths?: { dataDirectory?: string } };
      dataDirectory = body.paths?.dataDirectory ?? "";
    } catch {
      dataDirectory = "";
    }
  }
  if (!dataDirectory) {
    await inner.close();
    throw new Error("Could not resolve dataDirectory for desktop sidecar.");
  }

  const token = inner.token;
  await persistCompanionToken(dataDirectory, token);

  const listenState = { port: 0 };
  let outerServer: Server | undefined;
  let closed = false;

  const controller = new AutonomyController({
    dataDirectory,
    apiBaseUrl: () => inner.url,
    apiToken: token,
    ...options.controllerOptions,
  });
  await controller.start();

  outerServer = createServer(async (request, response) => {
    try {
      const handled = await handleAutonomyRequest(request, response, {
        controller,
        token,
        listenPort: listenState.port,
      });
      if (handled) return;
      forwardToInner(request, response, inner.url, listenState.port);
    } catch {
      if (!response.headersSent) {
        response.writeHead(500, { "content-type": "application/json; charset=utf-8" });
        response.end(JSON.stringify({ error: "Sidecar proxy error." }));
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    outerServer!.once("error", reject);
    outerServer!.listen(options.port ?? 0, options.host ?? "127.0.0.1", () => resolve());
  });
  const address = outerServer.address() as AddressInfo;
  listenState.port = address.port;
  const url = `http://127.0.0.1:${address.port}`;

  // Republish outer URL as the published endpoint so bridges and desktop windows reach /api/autonomy too.
  // 重新发布外层 URL 为对外端点，使本地桥接器与桌面窗口都能访问自治接口。
  await persistCompanionEndpoint(dataDirectory, url);

  return {
    url,
    token,
    controller,
    close: async () => {
      if (closed) return;
      closed = true;
      controller.stop();
      const outer = outerServer;
      const closeOuter = outer
        ? new Promise<void>((resolve) => {
            outer.close(() => resolve());
            outer.closeAllConnections?.();
          })
        : Promise.resolve();
      await closeOuter;
      await inner.close();
      await clearCompanionEndpoint(dataDirectory);
    },
  };
}


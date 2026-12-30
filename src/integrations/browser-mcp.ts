/**
 * Browser MCP: owner-enabled local preview and UI acceptance.
 *
 * The server is Playwright MCP (Microsoft's `@playwright/mcp`), but this module
 * is the policy layer clone-ai needs: which of its tools are exposed, what risk
 * each carries, and which workspace the browser starts in. The default install
 * exposes navigation, console, snapshot, evaluate, screenshot and keyboard.
 * The optional interaction mode uses accessibility references for form journeys.
 *
 * 浏览器 MCP：面向 Web 工作的本地、由所有者开启的观察工具。
 *
 * 服务器是 Playwright MCP（微软的 `@playwright/mcp`），但本模块才是 clone-ai 需要的策略层：
 * 暴露哪些工具、各自的风险等级、浏览器从哪个工作区启动。默认安装只暴露观察子集——导航、
 * 控制台、快照、求值、截图、键盘——绝不暴露 `browser_run_code_unsafe` 或文件上传。
 */
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type { StandingPolicy } from "../authority/standing-policy-store.ts";
import { resolveClonePaths } from "../config/clone-home.ts";
import type { McpServerConfig, McpToolDeclaration } from "../workers/mcp-client.ts";

export const BROWSER_MCP_SERVER_ID = "playwright";
export const BROWSER_MCP_VERSION = "0.0.85";
export const BROWSER_MCP_DEFAULT_PORT = 8135;
export const BROWSER_MCP_POLICY_ID = "browser-mcp-local-observation";

/**
 * The browser server, rooted at the project workspace. `--allowed-origins`
 * keeps the intended destination local; file:// is deliberately not enabled,
 * so the page cannot read arbitrary files from the machine. The browser profile
 * lives under the clone home (`--user-data-dir`) instead of memory, so a login
 * made in one turn survives the MCP server closing at the end of that turn.
 *
 * 浏览器服务器，根目录为项目工作区。`--allowed-origins` 把预期目的地限制在本机；刻意不开启
 * file://，因此页面读不到机器上的任意文件。浏览器 profile 通过 `--user-data-dir` 落在 clone
 * home 下而不是内存里，因此某一回合的登录态在该回合结束、MCP 服务器关闭后仍保留。
 */
export function browserMcpServer(
  workspace: string,
  port = BROWSER_MCP_DEFAULT_PORT,
  options: { version?: string; interactive?: boolean; profileDir?: string } = {},
): McpServerConfig {
  const version = options.version ?? BROWSER_MCP_VERSION;
  const interactive = options.interactive === true;
  // Chrome creates the user-data-dir itself; do not mkdir here so unit tests
  // never touch the owner's real clone home.
  // Chrome 会自行创建 user-data-dir；这里不 mkdir，避免单测触碰所有者真实的 clone home。
  const profileDirectory = options.profileDir ?? join(resolveClonePaths().dataDirectory, "browser-profiles", "playwright-preview");
  const args = [
    "--yes",
    `@playwright/mcp@${version}`,
    "--headless",
    "--browser",
    "chrome",
    "--user-data-dir",
    profileDirectory,
    "--ignore-roots",
    "--console-level",
    "error",
    "--allowed-origins",
    `http://127.0.0.1:${port}`,
    "--output-dir",
    ".playwright",
  ];
  return {
    id: BROWSER_MCP_SERVER_ID,
    enabled: true,
    transport: "stdio",
    command: interactive ? process.execPath : "npx",
    args: interactive
      ? [fileURLToPath(new URL("./browser-preview-mcp.mjs", import.meta.url)), String(port), ...args, "--no-webmcp", "--snapshot-mode", "none"]
      : args,
    cwd: workspace,
    timeoutMs: 120_000,
    tools: browserMcpTools(port, interactive),
  };
}

/**
 * The declared surface. The descriptions carry the argument shape because
 * clone-ai's MCP client deliberately does not load a server's own schema; the
 * owner declaration is the authority, including for what the model is told.
 *
 * 声明面。描述里带参数形状，因为 clone-ai 的 MCP 客户端刻意不加载服务器自己的 Schema；
 * 所有者声明才是权威，包括告诉模型什么。
 */
export function browserMcpTools(port = BROWSER_MCP_DEFAULT_PORT, interactive = false): McpToolDeclaration[] {
  const url = `http://127.0.0.1:${port}/`;
  const observation: McpToolDeclaration[] = [
    {
      name: "browser_navigate",
      risk: "read",
      description: `Open the local preview server in headless Chrome. Use ${url} in this workspace; navigation to other hosts is not part of this tool's purpose. Args: {"url": string}.`,
    },
    {
      name: "browser_console_messages",
      risk: "read",
      description: `Read the page console. Call after navigating and after each change. Args: {"level"?: "error"|"warning"|"info", "all"?: boolean}. Prefer level "error" to check for uncaught exceptions.`,
    },
    {
      name: "browser_snapshot",
      risk: "read",
      description: "Capture the page accessibility snapshot as text. Good for DOM/menu checks; a canvas-only game will look mostly empty.",
    },
    {
      name: "browser_evaluate",
      risk: "write",
      description: "Run one JavaScript expression in the page and return its JSON result. Use it to read game state, count scene objects, simulate a few frames, or assert that a control changed. Args: {\"function\": \"() => ({...})\"}. Keep the result small and JSON-serializable.",
    },
    {
      name: "browser_press_key",
      risk: "write",
      description: "Press one key in the page (for menus and simple controls). Args: {\"key\": string}. A held movement key needs browser_evaluate instead, because this tool releases the key after the press.",
    },
    {
      name: "browser_take_screenshot",
      risk: "write",
      pathField: "filename",
      description: "Take a screenshot and LOOK AT IT: the PNG comes back as an image you can see, so check roofs, detail, shadow and composition, then fix the code. Args: {\"filename\"?: string, \"fullPage\"?: boolean}. Call window.setVideoTime(t) with browser_evaluate first to land on an exact frame.",
    },
    {
      name: "browser_resize",
      risk: "write",
      description: "Resize the browser viewport. Args: {\"width\": number, \"height\": number}. Use 1280x720 and 1920x1080 for layout checks.",
    },
    {
      name: "browser_wait_for",
      risk: "read",
      description: "Wait for text to appear/disappear or for a number of seconds. Args: {\"text\"?: string, \"textGone\"?: string, \"time\"?: number}. Use a short time after navigating so the first frame exists.",
    },
    {
      name: "browser_navigate_back",
      risk: "read",
      description: "Go back in the page history. No arguments.",
    },
    {
      name: "browser_close",
      risk: "read",
      description: "Close the page. No arguments. The server also closes the browser when the step ends.",
    },
  ];
  if (!interactive) return observation;
  return [
    ...observation.filter((tool) => tool.name !== "browser_evaluate").map((tool) => {
      if (tool.name === "browser_press_key") return { ...tool, description: 'Press one key in the preview. Args: {"key": string}.' };
      if (tool.name === "browser_take_screenshot") return { ...tool, description: 'Save a screenshot to an approved workspace path. Args: {"filename": string, "fullPage"?: boolean}.' };
      return tool;
    }),
    {
      name: "browser_click",
      risk: "write",
      description: 'Click the control identified in the latest accessibility snapshot. Args: {"target": "e12"}. Capture a new snapshot to check the effect.',
    },
    {
      name: "browser_type",
      risk: "write",
      description: 'Fill the editable control identified in the latest snapshot. Args: {"target": "e12", "text": string}. Activate a separate button to submit.',
    },
    {
      name: "browser_select_option",
      risk: "write",
      description: 'Select option values on a dropdown from the latest snapshot. Args: {"target": "e12", "values": string[]}.',
    },
  ];
}

/**
 * A standing policy for the local preview server. It is deliberately narrow:
 * one host, read access, and only while the owner keeps this policy. The
 * browser is still a local observation tool; it cannot reach a remote host
 * through the declared URL surface.
 *
 * 本地预览服务器的常设策略。刻意很窄：一个主机、只读，且只在所有者保留此策略时有效。
 * 浏览器仍是本地观察工具；通过声明的 URL 面够不到远程主机。
 */
export function browserMcpPolicy(now = new Date()): StandingPolicy {
  return {
    id: BROWSER_MCP_POLICY_ID,
    label: "Browser MCP: local preview observation",
    scopes: [{ domain: "network", resource: "127.0.0.1", access: "read" }],
    maxAutonomy: "act_auto",
    createdAt: now.toISOString(),
  };
}

/** Merge a server into an mcp.json document without dropping other servers. 合并服务器，不丢其他服务器。 */
export { mergeMcpConfig, mergeAuthority } from "./mcp-config.ts";

/** The one paragraph a workspace can carry so a user prompt stays short. 工作区里的一段说明，让用户提示词保持简短。 */
export function browserMcpInstructions(port = BROWSER_MCP_DEFAULT_PORT, interactive = false): string {
  if (interactive) {
    return [
      "## Local browser verification",
      "",
      `Open the local preview at http://127.0.0.1:${port}/ with playwright.browser_navigate.`,
      "Call browser_snapshot for control references. In a write-capable step, use current accessibility snapshot references with browser_click, browser_type, and browser_select_option. Refresh the snapshot when the page changes or a reference is stale.",
      "Check the resulting snapshot and console errors against the acceptance criteria. Save a screenshot if requested and report exactly which outcome was observed.",
    ].join("\n");
  }
  return [
    "## Local browser verification",
    "",
    `A read-only static server serves this workspace at http://127.0.0.1:${port}/.`,
    "The `playwright.*` tools are available to workers: `browser_navigate` opens that URL,",
    "`browser_console_messages` returns errors, `browser_evaluate` reads game/DOM state, and",
    "`browser_take_screenshot` returns the PNG **as an image you can see**. After writing or editing",
    "a page, navigate once, check console errors, then take a screenshot and look at it — check",
    "composition, detail, shadow and colour, fix what looks wrong, and repeat until it looks good.",
    "Do not navigate to other hosts.",
  ].join("\n");
}

/** Only the runs that are allowed to use the preview: the local host and port. 仅允许本地预览的 URL。 */
export function isLocalPreviewUrl(url: string, port = BROWSER_MCP_DEFAULT_PORT): boolean {
  try {
    const parsed = new URL(url);
    return parsed.origin === new URL(`http://127.0.0.1:${port}`).origin && parsed.href.startsWith(`${parsed.origin}/`);
  } catch {
    return false;
  }
}

import { realpathSync } from "node:fs";
import { join } from "node:path";

import { loadAgentExecConfig } from "../mcp/agent-exec-server.ts";
import { loadMcpConfig, MCP_CONFIG_FILE } from "../workers/mcp-client.ts";
import { AGENT_EXEC_SERVER_ID, agentExecConfigPath, agentExecHasSandboxProfile } from "./agent-exec-mcp.ts";
import { BROWSER_MCP_SERVER_ID } from "./browser-mcp.ts";

/** Only owner-enabled, declared acceptance tools enter the planner's brief. 规划说明只列所有者开启并声明的验收工具。 */
export async function acceptanceGuidance(dataDirectory: string, workspacePath: string): Promise<string[]> {
  const { servers } = await loadMcpConfig(join(dataDirectory, MCP_CONFIG_FILE));
  const guidance: string[] = [];
  const browser = servers.find((server) => server.id === BROWSER_MCP_SERVER_ID && server.enabled);
  if (browser !== undefined && (browser.cwd === undefined || sameWorkspace(browser.cwd, workspacePath))) {
    const observationCandidates = [
      "browser_navigate", "browser_navigate_back", "browser_snapshot", "browser_find",
      "browser_console_messages", "browser_network_requests", "browser_take_screenshot",
    ];
    const actionCandidates = [
      "browser_click", "browser_type", "browser_fill_form", "browser_select_option",
      "browser_press_key", "browser_take_screenshot",
    ];
    const observations = observationCandidates.filter((name) => browser.tools?.some((tool) => tool.name === name && tool.risk === "read"));
    const actions = actionCandidates.filter((name) => browser.tools?.some((tool) => tool.name === name && tool.risk === "write"));
    if (observations.length > 0) guidance.push(`- Local browser observation: ${observations.map((name) => `playwright.${name}`).join(", ")}.`);
    if (actions.length > 0) guidance.push(`- Local browser acceptance in a write-capable Worker step: ${actions.map((name) => `playwright.${name}`).join(", ")}. Use current snapshot references and capture the resulting state.`);
  }

  const exec = servers.find((server) => server.id === AGENT_EXEC_SERVER_ID && server.enabled);
  if (exec !== undefined && sameWorkspace(exec.cwd, workspacePath) && exec.tools?.some((tool) => tool.name === "run_command" && tool.risk === "write")) {
    const { config } = loadAgentExecConfig(agentExecConfigPath(dataDirectory));
    if (config !== undefined && config.commands.length > 0 && sameWorkspace(config.workspace, workspacePath)) {
      const names = sandboxCheckNames(dataDirectory, config).slice(0, 10);
      if (names.length > 0) {
        guidance.push(`- Kernel acceptance can execute these named sandbox checks: ${names.join(", ")}. Use Approved check: <name> as a complete acceptance criterion in a reversible_write step.`);
      }
      const operations = ["list_commands", "start_command", "poll_command", "stop_command"].filter((name) => exec.tools?.some((tool) => tool.name === name && tool.risk !== "external" && tool.risk !== undefined));
      guidance.push(`- Worker command checks: ${["run_command", ...operations].map((name) => `agent-exec.${name}`).join(", ")}. Run a named command from the owner catalog and inspect its exit status.`);
    }
  }

  const desktop = servers.find((server) => server.id === "computer-use" && server.enabled);
  if (desktop?.tools?.some((tool) => tool.name === "snapshot" && tool.risk === "read")) {
    const observations = ["snapshot", "screenshot"].filter((name) => desktop.tools?.some((tool) => tool.name === name && tool.risk === "read"));
    const actions = ["press", "set_text", "click", "scroll", "press_key"].filter((name) => desktop.tools?.some((tool) => tool.name === name && tool.risk === "write"));
    guidance.push(`- The Worker can inspect the configured foreground macOS app with ${observations.map((name) => `computer-use.${name}`).join(", ")}. Session and OS permissions apply.`);
    if (actions.length > 0) guidance.push(`- For authorized changes to the app, use ${actions.map((name) => `computer-use.${name}`).join(", ")} in a write-capable step and refresh the snapshot after actions. Your own mouse or keyboard input takes priority; an action is refused while you are active.`);
    if (desktop.tools?.some((tool) => tool.name === "act" && tool.risk === "write")) {
      guidance.push("- When several actions are already known, send them in one computer-use.act call instead of one call per action: it runs them in order against the last snapshot and returns a fresh snapshot, so one model round covers the whole sequence.");
    }
    if (desktop.tools?.some((tool) => tool.name === "highlight" && tool.risk === "read")) {
      guidance.push("- Use computer-use.highlight to point at a control on the screen; the overlay never intercepts your mouse.");
    }
  }
  return guidance;
}

/** Names available to the independent verifier for one workspace. 独立验收器在当前工作区可执行的名称。 */
export async function installedSandboxCheckNames(dataDirectory: string, workspacePath: string): Promise<string[]> {
  const { servers } = await loadMcpConfig(join(dataDirectory, MCP_CONFIG_FILE));
  const exec = servers.find((server) => server.id === AGENT_EXEC_SERVER_ID && server.enabled);
  if (!sameWorkspace(exec?.cwd, workspacePath) || !exec?.tools?.some((tool) => tool.name === "run_command" && tool.risk === "write")) return [];
  const { config } = loadAgentExecConfig(agentExecConfigPath(dataDirectory));
  return config === undefined || !sameWorkspace(config.workspace, workspacePath) ? [] : sandboxCheckNames(dataDirectory, config);
}

function sandboxCheckNames(dataDirectory: string, config: NonNullable<ReturnType<typeof loadAgentExecConfig>["config"]>): string[] {
  if (!agentExecHasSandboxProfile(dataDirectory, config.sandboxProfile)) return [];
  return config.commands.map((command) => command.name).filter((name) => /^[A-Za-z0-9][A-Za-z0-9:_-]{0,63}$/.test(name));
}

function sameWorkspace(path: string | undefined, workspace: string): boolean {
  if (path === undefined) return false;
  try {
    return realpathSync(path) === realpathSync(workspace);
  } catch {
    return false;
  }
}

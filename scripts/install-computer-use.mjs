#!/usr/bin/env node
import { copyFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { readJsonFile, writeJsonAtomic } from "../src/config/json-file.ts";
import { DEFAULT_ISOLATED_OBSERVATION, isolatedBrowserToolDeclarations } from "../src/mcp/isolated-browser-computer-use.ts";
import { COMPUTER_USE_ISOLATION, COMPUTER_USE_SERVER_ID } from "../src/workers/mcp-client.ts";
import { mergeMcpConfig } from "../src/integrations/mcp-config.ts";

const SERVER_SOURCE = fileURLToPath(new URL("../src/mcp/isolated-browser-computer-use.ts", import.meta.url));
const PNG_OVERLAY_SOURCE = fileURLToPath(new URL("../src/mcp/png-overlay.ts", import.meta.url));
const REMOTE_HELPER_DEFAULT = "/usr/local/bin/CloneAIComputerUse";

const { values } = parseArgs({ options: {
  "app-id": { type: "string", multiple: true },
  url: { type: "string" },
  "allowed-origin": { type: "string", multiple: true },
  width: { type: "string" },
  height: { type: "string" },
  chrome: { type: "string" },
  "profile-dir": { type: "string" },
  "remote-host": { type: "string" },
  "remote-helper": { type: "string" },
  "clone-home": { type: "string" },
  print: { type: "boolean" },
} });

const cloneHome = resolve(values["clone-home"] ?? join(homedir(), ".clone"));
const path = join(cloneHome, "mcp.json");
const browserServerPath = join(cloneHome, "mcp-servers", "isolated-browser-computer-use.ts");
const pngOverlayPath = join(cloneHome, "mcp-servers", "png-overlay.ts");

const browserToolRisks = {
  screenshot: "read",
  snapshot: "read",
  navigate: "write",
  click: "write",
  fill: "write",
  type: "write",
  key: "write",
  scroll: "write",
  drag: "write",
  wait: "read",
  wait_for: "read",
  timeline: "read",
  act: "write",
};
const browserTools = isolatedBrowserToolDeclarations(1280, 800, { observation: DEFAULT_ISOLATED_OBSERVATION }).map((tool) => ({
  ...tool,
  risk: browserToolRisks[tool.name],
}));

const remoteTools = [
  { name: "snapshot", risk: "read", description: "Read the foreground window inside the isolated macOS guest and return control refs. Args: {}." },
  { name: "press", risk: "write", description: 'Press an enabled guest-app button or checkbox by snapshot ref. Args: {"ref": string}.' },
  { name: "set_text", risk: "write", description: 'Set a non-secure guest-app text field. Args: {"ref": string, "text": string}.' },
  { name: "screenshot", risk: "read", description: "Capture the selected window inside the isolated macOS guest as PNG. Args: {}." },
  { name: "click", risk: "write", description: 'Click a guest-app snapshot ref or normalized window point. Args: {"ref"?: string, "x"?: number, "y"?: number, "button"?: "left"|"right", "count"?: 1|2}.' },
  { name: "scroll", risk: "write", description: 'Scroll a guest-app window at a ref or its center. Args: {"ref"?: string, "deltaX"?: number, "deltaY"?: number}.' },
  { name: "press_key", risk: "write", description: 'Press a bounded key or cmd+a/cmd+c/cmd+v inside the isolated guest. Args: {"key": string, "modifiers"?: string[]}.' },
  { name: "highlight", risk: "read", description: "Draw a short outline inside the isolated guest window (never on the user's desktop). Args: {\"ref\"?: string, \"x\"?: number, \"y\"?: number, \"width\"?: number, \"height\"?: number}." },
  { name: "act", risk: "write", description: 'Run up to 12 guest-app actions against the last snapshot and return per-action results plus a fresh snapshot. Args: {"actions": array}.' },
];

function fail(message) {
  console.error(message);
  process.exit(2);
}

function validateBundleIds(raw) {
  const appIds = raw.flatMap((value) => value.split(",")).map((value) => value.trim()).filter(Boolean);
  if (appIds.length === 0 || appIds.some((appId) => !/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(appId) || appId.length > 255)) {
    fail("Specify one or more apps with --app-id <bundle-id> (repeat the flag for multiple apps).");
  }
  return appIds;
}

function validateHttpUrl(raw, label) {
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    fail(`${label} must be a valid URL.`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") fail(`${label} must use http or https.`);
  if (parsed.username || parsed.password) fail(`${label} must not contain embedded credentials.`);
  return parsed;
}

function shellQuote(value) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

if (values.url !== undefined || (values["allowed-origin"]?.length ?? 0) > 0) {
  if (values["remote-host"] !== undefined || values["remote-helper"] !== undefined || (values["app-id"]?.length ?? 0) > 0) {
    fail("Choose either isolated browser mode (--url/--allowed-origin) or remote macOS mode (--remote-host/--app-id), not both.");
  }
  const startUrl = values.url === undefined ? undefined : validateHttpUrl(values.url, "--url").href;
  const origins = (values["allowed-origin"] ?? []).flatMap((value) => value.split(",")).map((value) => value.trim()).filter(Boolean);
  if (origins.length === 0 && startUrl === undefined) fail("Provide --url or at least one --allowed-origin.");
  const normalizedOrigins = origins.map((origin) => validateHttpUrl(origin, "--allowed-origin").origin);
  if (startUrl !== undefined) {
    const startOrigin = new URL(startUrl).origin;
    if (normalizedOrigins.length === 0) normalizedOrigins.push(startOrigin);
    else if (!normalizedOrigins.includes(startOrigin)) fail("--url must belong to an allowed origin.");
  }
  const args = ["--experimental-strip-types", browserServerPath];
  if (startUrl !== undefined) args.push("--url", startUrl);
  for (const origin of [...new Set(normalizedOrigins)]) args.push("--allowed-origin", origin);
  if (values.width !== undefined) args.push("--width", values.width);
  if (values.height !== undefined) args.push("--height", values.height);
  if (values.chrome !== undefined) args.push("--chrome", resolve(values.chrome));
  if (values["profile-dir"] !== undefined) args.push("--profile-dir", resolve(values["profile-dir"]));
  const server = {
    id: COMPUTER_USE_SERVER_ID,
    enabled: true,
    transport: "stdio",
    directMainAgent: true,
    isolation: COMPUTER_USE_ISOLATION,
    command: process.execPath,
    args,
    timeoutMs: 30_000,
    tools: browserTools,
  };
  if (values.print) {
    console.log(JSON.stringify(server, null, 2));
  } else {
    const merged = mergeMcpConfig(await readJsonFile(path), server);
    await mkdir(dirname(browserServerPath), { recursive: true });
    await copyFile(SERVER_SOURCE, browserServerPath);
    await copyFile(PNG_OVERLAY_SOURCE, pngOverlayPath);
    await writeJsonAtomic(path, merged);
    console.log(`Installed isolated browser computer-use in ${path}.`);
    console.log("The agent works in an isolated headless Chrome profile saved in the clone home, so logins persist across turns; it never controls your desktop.");
  }
} else if (values["remote-host"] !== undefined || values["remote-helper"] !== undefined) {
  if (values["remote-host"] === undefined) fail("Remote macOS mode requires --remote-host user@vm-host.");
  if (values["remote-host"].startsWith("-") || !/^[A-Za-z0-90-9._-]+(?:@[A-Za-z0-90-9.:_-]+)?$/.test(values["remote-host"])) {
    fail("--remote-host must be an SSH destination such as clone@mac-vm.local.");
  }
  const appIds = validateBundleIds(values["app-id"] ?? []);
  const remoteHelper = values["remote-helper"] ?? REMOTE_HELPER_DEFAULT;
  if (!remoteHelper.startsWith("/") || /[\0\r\n]/.test(remoteHelper)) {
    fail("--remote-helper must be an absolute POSIX path inside the isolated macOS guest.");
  }
  const remoteCommand = `${shellQuote(remoteHelper)} ${shellQuote(appIds.join(","))} --isolated-guest`;
  const server = {
    id: COMPUTER_USE_SERVER_ID,
    enabled: true,
    transport: "stdio",
    directMainAgent: true,
    isolation: COMPUTER_USE_ISOLATION,
    command: "/usr/bin/ssh",
    args: ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", values["remote-host"], remoteCommand],
    timeoutMs: 15_000,
    tools: remoteTools,
  };
  if (values.print) {
    console.log(JSON.stringify(server, null, 2));
  } else {
    const merged = mergeMcpConfig(await readJsonFile(path), server);
    await writeJsonAtomic(path, merged);
    console.log(`Installed remote isolated computer-use in ${path}.`);
    console.log("The Swift helper runs only inside the dedicated macOS guest named by --remote-host; the local desktop is never touched.");
  }
} else if ((values["app-id"]?.length ?? 0) > 0) {
  fail("Shared-desktop computer-use is no longer supported. Use --url/--allowed-origin for an isolated browser workspace, or --remote-host with --app-id for a dedicated macOS guest.");
} else {
  fail("Choose isolated browser mode (--url/--allowed-origin) or remote macOS mode (--remote-host/--app-id).");
}

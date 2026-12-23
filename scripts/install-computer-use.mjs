#!/usr/bin/env node
import { access } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { readJsonFile, writeJsonAtomic } from "../src/config/json-file.ts";
import { mergeMcpConfig } from "../src/integrations/mcp-config.ts";

const { values } = parseArgs({ options: {
  "app-id": { type: "string", multiple: true }, helper: { type: "string" }, "clone-home": { type: "string" }, print: { type: "boolean" },
} });
if (process.platform !== "darwin") throw new Error("Computer Use requires macOS Accessibility.");
const appIds = (values["app-id"] ?? []).flatMap((value) => value.split(",")).map((value) => value.trim()).filter(Boolean);
if (appIds.length === 0 || appIds.some((appId) => !/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(appId) || appId.length > 255)) {
  throw new Error("Specify one or more apps with --app-id <bundle-id> (repeat the flag for multiple apps).");
}
const helper = resolve(values.helper ?? "dist/Clone AI.app/Contents/Resources/CloneAIComputerUse");
await access(helper, constants.X_OK);
const path = join(resolve(values["clone-home"] ?? join(homedir(), ".clone")), "mcp.json");
const server = {
  id: "computer-use", enabled: true, transport: "stdio", directMainAgent: true, command: helper, args: [appIds.join(",")], timeoutMs: 15_000,
  tools: [
    { name: "snapshot", risk: "read", description: `Read the foreground window of ${appIds.join(", ")}. Call without arguments. Use the exact control ref from the returned semantic snapshot.` },
    { name: "press", risk: "write", description: 'Press an enabled button or checkbox in the selected app. Args: {"ref": string}. Refresh the snapshot after each action.' },
    { name: "set_text", risk: "write", description: 'Set a non-secure editable field in the selected app. Args: {"ref": string, "text": string}. Refresh the snapshot after each action.' },
    { name: "screenshot", risk: "read", description: 'Capture the selected app window as an image for visual inspection. Screen Recording permission is required.' },
    { name: "click", risk: "write", description: 'Click a snapshot ref or normalized window point. Args: {"ref"?: string, "x"?: number, "y"?: number, "button"?: "left"|"right", "count"?: 1|2}.' },
    { name: "scroll", risk: "write", description: 'Scroll at a snapshot ref or the window center. Args: {"ref"?: string, "deltaX"?: number, "deltaY"?: number}.' },
    { name: "press_key", risk: "write", description: 'Press a bounded key or cmd+a/cmd+c/cmd+v with {"key": string, "modifiers"?: string[]}.' },
    { name: "highlight", risk: "read", description: 'Draw a temporary on-screen highlight around a ref or normalized rectangle. It never intercepts your mouse.' },
    { name: "act", risk: "write", description: 'Run several actions in order against the last snapshot and return one result per action plus a fresh snapshot. Args: {"actions": [{"name": "press"|"set_text"|"click"|"scroll"|"press_key", ...}]}. At most 12 actions; the batch stops at the first failure.' },
  ],
};
const merged = mergeMcpConfig(await readJsonFile(path), server);
if (values.print) console.log(JSON.stringify(server, null, 2));
else {
  await writeJsonAtomic(path, merged);
  console.log(`Installed computer-use for ${appIds.join(", ")} in ${path}. Open the app and authorize the helper under System Settings > Privacy & Security > Accessibility.`);
}

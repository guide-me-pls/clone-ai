#!/usr/bin/env node
import { access } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { readJsonFile, writeJsonAtomic } from "../src/config/json-file.ts";
import { mergeMcpConfig } from "../src/integrations/mcp-config.ts";

const { values } = parseArgs({ options: {
  "app-id": { type: "string" }, helper: { type: "string" }, "clone-home": { type: "string" }, print: { type: "boolean" },
} });
if (process.platform !== "darwin") throw new Error("Computer Use requires macOS Accessibility.");
const appId = values["app-id"];
if (appId === undefined || !/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(appId) || appId.length > 255) {
  throw new Error("Specify one app with --app-id <bundle-id>.");
}
const helper = resolve(values.helper ?? "dist/Clone AI.app/Contents/Resources/CloneAIComputerUse");
await access(helper, constants.X_OK);
const path = join(resolve(values["clone-home"] ?? join(homedir(), ".clone")), "mcp.json");
const server = {
  id: "computer-use", enabled: true, transport: "stdio", command: helper, args: [appId], timeoutMs: 15_000,
  tools: [
    { name: "snapshot", risk: "read", description: `Read the foreground window of ${appId}. Call without arguments. Use the exact control ref from the returned semantic snapshot.` },
    { name: "press", risk: "write", description: 'Press an enabled button or checkbox in the selected app. Args: {"ref": string}. Refresh the snapshot after each action.' },
    { name: "set_text", risk: "write", description: 'Set a non-secure editable field in the selected app. Args: {"ref": string, "text": string}. Refresh the snapshot after each action.' },
  ],
};
const merged = mergeMcpConfig(await readJsonFile(path), server);
if (values.print) console.log(JSON.stringify(server, null, 2));
else {
  await writeJsonAtomic(path, merged);
  console.log(`Installed computer-use for ${appId} in ${path}. Open the app and authorize the helper under System Settings > Privacy & Security > Accessibility.`);
}

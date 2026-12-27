#!/usr/bin/env node
/**
 * Print the local voice transcript log (raw, live preview, model cleanup).
 *
 * Usage:
 *   npm run voice:log -- [--limit N] [--json] [--data-dir DIR]
 *
 * Reads `<dataDirectory>/voice/transcripts.jsonl` written by
 * `POST /api/voice/refine`; no provider call is made.
 *
 * 打印本地语音录音记录（原始转写、实时预览、模型校对）。
 *
 * 用法：
 *   npm run voice:log -- [--limit N] [--json] [--data-dir DIR]
 *
 * 读取 `POST /api/voice/refine` 写入的 `<dataDirectory>/voice/transcripts.jsonl`；
 * 不调用任何 Provider。
 */
import { resolve } from "node:path";

import { resolveClonePaths } from "../src/config/clone-home.ts";
import { readVoiceTranscriptLog, voiceTranscriptsFile } from "../src/desktop/voice-refine.ts";

const args = process.argv.slice(2);
const flagValue = (name) => {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
};
if (args.includes("--help") || args.includes("-h")) {
  console.log("Usage: npm run voice:log -- [--limit N] [--json] [--data-dir DIR]");
  process.exit(0);
}
const dataDirectory = resolve(flagValue("--data-dir") ?? resolveClonePaths().dataDirectory);
const rawLimit = Number(flagValue("--limit") ?? "20");
const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.trunc(rawLimit) : 20;
const records = await readVoiceTranscriptLog(dataDirectory, limit);

if (args.includes("--json")) {
  console.log(JSON.stringify(records, null, 2));
  process.exit(0);
}
if (records.length === 0) {
  console.log(`No voice transcripts recorded yet: ${voiceTranscriptsFile(dataDirectory)}`);
  process.exit(0);
}
console.log(`Voice transcripts (${records.length}, newest last) from ${voiceTranscriptsFile(dataDirectory)}`);
for (const [index, record] of records.entries()) {
  const status = record.refined ? "refined" : `raw (${record.fallbackReason ?? "unchanged"})`;
  console.log(`\n#${index + 1} ${record.at} · ${record.locale} · ${record.elapsedMs} ms · ${status}${record.model ? ` · ${record.model}` : ""}`);
  if (record.preview && record.preview !== record.raw) console.log(`  preview: ${record.preview}`);
  console.log(`  raw:     ${record.raw}`);
  console.log(`  final:   ${record.text}`);
}

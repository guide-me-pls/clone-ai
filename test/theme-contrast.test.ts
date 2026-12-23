import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

interface ThemeTokens {
  [name: string]: string;
}

function variables(block: string): ThemeTokens {
  const values: ThemeTokens = {};
  for (const match of block.matchAll(/(--qw-[a-z0-9-]+):\s*([^;]+);/g)) {
    values[match[1]!] = match[2]!.trim();
  }
  return values;
}

function luminance(hex: string): number {
  const value = hex.replace("#", "");
  const channels = [0, 2, 4].map((index) => Number.parseInt(value.slice(index, index + 2), 16) / 255);
  const linear = channels.map((channel) => channel <= 0.03928
    ? channel / 12.92
    : ((channel + 0.055) / 1.055) ** 2.4);
  return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!;
}

function contrast(foreground: string, background: string): number {
  const first = luminance(foreground);
  const second = luminance(background);
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

test("light and dark semantic text roles meet normal-text contrast", async () => {
  const source = await readFile(join(process.cwd(), "apps", "desktop", "ui", "tokens.css"), "utf8");
  const light = variables(source.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1] ?? "");
  const dark = { ...light, ...variables(source.match(/html\[data-theme="dark"\]\s*\{([\s\S]*?)\n\}/)?.[1] ?? "") };
  const pairs: Array<[string, string]> = [
    ["--qw-text", "--qw-canvas"],
    ["--qw-text", "--qw-surface-raised"],
    ["--qw-text-secondary", "--qw-surface"],
    ["--qw-text-tertiary", "--qw-surface"],
    ["--qw-accent-contrast", "--qw-accent"],
    ["--qw-success", "--qw-success-soft"],
    ["--qw-warning", "--qw-warning-soft"],
    ["--qw-danger", "--qw-danger-soft"],
    ["--qw-info", "--qw-info-soft"],
    ["--qw-diff-added", "--qw-diff-added-soft"],
    ["--qw-diff-removed", "--qw-diff-removed-soft"],
  ];

  for (const [name, tokens] of [["light", light], ["dark", dark]] as const) {
    for (const [foregroundName, backgroundName] of pairs) {
      const foreground = tokens[foregroundName];
      const background = tokens[backgroundName];
      assert.ok(foreground !== undefined, `${name} is missing ${foregroundName}`);
      assert.ok(background !== undefined, `${name} is missing ${backgroundName}`);
      const ratio = contrast(foreground, background);
      assert.ok(
        ratio >= 4.5,
        `${name} ${foregroundName} on ${backgroundName} has contrast ${ratio.toFixed(2)}; expected at least 4.50`,
      );
    }
  }
});

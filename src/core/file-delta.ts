import { isUtf8 } from "node:buffer";
import { diff } from "node:util";

export type FileContents = Buffer | null;

interface Edit {
  start: number;
  end: number;
  lines: string[];
}

function linesOf(data: FileContents): string[] | undefined {
  if (data === null) return [];
  if (data.length > 1_000_000 || data.includes(0) || !isUtf8(data)) return undefined;
  return data.toString("utf8").match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

function lineEdits(base: string[], next: string[]): Edit[] | undefined {
  let start = 0;
  while (start < base.length && base[start] === next[start]) start++;
  let tail = 0;
  while (tail < Math.min(base.length, next.length) - start && base[base.length - tail - 1] === next[next.length - tail - 1]) tail++;
  if (base.length + next.length - 2 * (start + tail) > 4_000) return undefined;
  const pieces = diff(next.slice(start, next.length - tail), base.slice(start, base.length - tail));
  const edits: Edit[] = [];
  let current: Edit | undefined;
  for (const [operation, line] of pieces) {
    if (operation === 0) {
      start++;
      current = undefined;
      continue;
    }
    if (!current) {
      current = { start, end: start, lines: [] };
      edits.push(current);
    }
    if (operation === 1) current.lines.push(line);
    else current.end = ++start;
  }
  return edits;
}

function renderLine(prefix: string, line: string): string {
  return prefix + (line.endsWith("\n") ? line.slice(0, -1) : line + "\n\\ No newline at end of file");
}

export interface FileDeltaStats {
  additions: number;
  deletions: number;
  binary?: true;
  truncated?: true;
}

/**
 * Count added and removed lines without rendering the diff text.
 * 只统计新增与删除的行数，不拼接 diff 文本。
 */
export function fileDeltaStats(before: FileContents, after: FileContents): FileDeltaStats {
  const base = linesOf(before);
  const next = linesOf(after);
  if (!base || !next) return { binary: true, additions: 0, deletions: 0 };
  // Identical line arrays would make util.diff compare two empty slices, which throws; report no change instead.
  // 行数组完全相同时 util.diff 会比较两个空切片并抛错；这里直接报告无变化。
  if (base.length === next.length && base.every((line, index) => line === next[index])) return { additions: 0, deletions: 0 };
  const edits = lineEdits(base, next);
  if (!edits) return { truncated: true, additions: 0, deletions: 0 };
  let additions = 0;
  let deletions = 0;
  for (const edit of edits) {
    additions += edit.lines.length;
    deletions += edit.end - edit.start;
  }
  return { additions, deletions };
}

export function fileDelta(before: FileContents, after: FileContents) {
  const base = linesOf(before);
  const next = linesOf(after);
  if (!base || !next) {
    const beforeBytes = before?.length ?? 0;
    const afterBytes = after?.length ?? 0;
    return {
      binary: true,
      additions: 0,
      deletions: 0,
      diff: "",
      note: `Binary or large file (${beforeBytes} -> ${afterBytes} bytes); full contents are snapshotted for restore.`,
    };
  }
  const edits = base && next && lineEdits(base, next);
  if (!edits || !base) return undefined;
  let additions = 0;
  let deletions = 0;
  const output: string[] = [];
  for (const edit of edits) {
    const removed = base.slice(edit.start, edit.end);
    const offset = edit.start + additions - deletions;
    output.push("@@ -" + (edit.start + Number(removed.length > 0)) + "," + removed.length
      + " +" + (offset + Number(edit.lines.length > 0)) + "," + edit.lines.length + " @@");
    for (const line of removed) output.push(renderLine("-", line));
    for (const line of edit.lines) output.push(renderLine("+", line));
    additions += edit.lines.length;
    deletions += removed.length;
  }
  return { binary: false, additions, deletions, diff: output.join("\n") };
}

export function inverseContents(before: FileContents, after: FileContents, current: FileContents): FileContents | undefined {
  if (current === after || current && after && current.equals(after)) return before;
  if (before === null || after === null || current === null) return undefined;
  const base = linesOf(after);
  const target = linesOf(before);
  const live = linesOf(current);
  if (!base || !target || !live) return undefined;
  const inverse = lineEdits(base, target);
  const later = lineEdits(base, live);
  if (!inverse || !later) return undefined;
  const changes = [...inverse, ...later].sort((left, right) => left.start - right.start);
  const output: string[] = [];
  let cursor = 0;
  let previousStart = -1;
  for (const edit of changes) {
    if (edit.start < cursor || edit.start === previousStart) return undefined;
    output.push(base.slice(cursor, edit.start).join(""), edit.lines.join(""));
    cursor = edit.end;
    previousStart = edit.start;
  }
  return Buffer.from(output.join("") + base.slice(cursor).join(""));
}

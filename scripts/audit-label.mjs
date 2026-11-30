#!/usr/bin/env node
/**
 * Owner labeling for grader calibration — a maintenance script, not a product
 * CLI.
 *
 * Usage:
 *   node --experimental-strip-types scripts/audit-label.mjs --status [--home <dir>]
 *   node --experimental-strip-types scripts/audit-label.mjs [--dry-run] [--home <dir>]
 *   node --experimental-strip-types scripts/audit-label.mjs --run <id> --verdict pass|fail --reason "<one line>" [--home <dir>]
 *
 * `--status` says how many finished runs are labeled. The default mode lists
 * every finished, unlabeled run BLIND — objective, plan step titles and the
 * evidence the owner can open — and hides the system status, the verification
 * summary and any judge reason, so the label is the owner's own reading and
 * not an echo of the system. Each listed run is recorded through `labelRun`
 * with pass or fail plus a one-line reason. `--dry-run` prints and writes
 * nothing. A running run is refused.
 *
 * 供评分器校准使用的所有者标注——维护脚本，不是产品 CLI。
 *
 * `--status` 报告已结束的 Run 里有几个已标注。默认模式把每个已结束且未标注的 Run
 * 盲列出来——目标、计划步骤标题、所有者能打开的证据——并隐藏系统状态、验证摘要与任何
 * 裁判理由，使标注是所有者自己的阅读，而不是系统判定的回声。列出的每个 Run 都通过
 * `labelRun` 记下通过或失败外加一行理由。`--dry-run` 只打印、不写入。运行中的 Run 会被拒绝。
 */
import { mkdir } from "node:fs/promises";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

import { labelRun, loadAudits } from "../src/audit/audit-service.ts";
import { resolveClonePaths } from "../src/config/clone-home.ts";
import { createJournalStore } from "../src/core/sqlite-journal.ts";

/** Statuses a run may be labeled in; anything else is still moving. 可以标注的状态；其他状态都还在进行中。 */
export const LABELABLE_STATUSES = new Set(["completed", "failed", "cancelled", "waiting_review"]);

/** @param {{ status: string }} record */
export function isFinished(record) {
  return LABELABLE_STATUSES.has(record.status);
}

/** The runs the default mode lists: finished, and not yet labeled. 默认模式列出的 Run：已结束且尚未标注。 */
export function selectUnlabeled(records) {
  return records.filter((record) => isFinished(record) && record.label === undefined);
}

/**
 * The blind card. Deliberately reads only objective, title, plan titles and
 * evidence; the status, verification, judge and outcome fields are never
 * touched, which is what the blind test checks by flipping them.
 * 盲卡。刻意只读目标、标题、计划标题与证据；状态、验证、裁判与结局字段从不被触碰——
 * 盲测正是通过翻转它们来检验这一点。
 *
 * @param {import("../src/audit/run-audit.ts").RunAuditRecord} record
 */
export function blindLabelCard(record) {
  const objective = (record.objective ?? record.taskTitle ?? "(no objective was journaled)").replace(/\s+/g, " ").trim();
  const lines = [
    `run ${record.runId}${record.createdAt === undefined ? "" : `  created ${record.createdAt}`}`,
    `  objective: ${objective}`,
    `  plan:${record.plan.length === 0 ? " (none journaled)" : ""}`,
    ...record.plan.map((step, index) => `    ${index + 1}. ${step.title.replace(/\s+/g, " ").trim()}`),
    `  evidence:${record.evidence.length === 0 ? " (none)" : ""}`,
    ...record.evidence.map((item) => {
      const locator = item.locator === undefined ? "" : ` @ ${item.locator}`;
      return `    - ${item.kind}${locator}: ${item.summary.replace(/\s+/g, " ").trim()}`;
    }),
  ];
  return lines.join("\n");
}

/**
 * Parses one answer line: `pass <reason>`, `fail <reason>`, or `skip`.
 * 解析一行回答：`pass <理由>`、`fail <理由>` 或 `skip`。
 *
 * @param {string} line
 * @returns {{ verdict: "pass" | "fail"; reason: string } | "skip" | undefined}
 */
export function parseAnswer(line) {
  const trimmed = line.trim();
  if (trimmed.length === 0 || /^skip$/i.test(trimmed) || /^q(uit)?$/i.test(trimmed)) return "skip";
  const match = /^(pass|fail)\b\s*(.*)$/i.exec(trimmed);
  if (match === null) return undefined;
  return { verdict: /** @type {"pass" | "fail"} */ (match[1].toLowerCase()), reason: match[2].trim() };
}

function usage() {
  return [
    "Usage:",
    "  audit-label.mjs --status [--home <dir>]",
    "  audit-label.mjs [--dry-run] [--home <dir>]",
    "  audit-label.mjs --run <id> --verdict pass|fail --reason \"<one line>\" [--home <dir>]",
  ].join("\n");
}

function parseArgs(argv) {
  const options = { status: false, dryRun: false, help: false, home: undefined, run: undefined, verdict: undefined, reason: undefined };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--status") options.status = true;
    else if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--home") options.home = argv[++index];
    else if (arg === "--run") options.run = argv[++index];
    else if (arg === "--verdict") options.verdict = argv[++index];
    else if (arg === "--reason") options.reason = argv[++index];
    else throw new Error(`Unknown argument: ${arg}\n${usage()}`);
  }
  return options;
}

async function main(argv) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log(usage());
    return 0;
  }
  const dataDirectory = options.home === undefined ? resolveClonePaths().dataDirectory : resolveClonePaths({ dataDirectory: options.home }).dataDirectory;
  // The store opens a file inside the directory and will not create the directory itself.
  // 存储会在目录里打开文件，但不会自己创建目录。
  await mkdir(dataDirectory, { recursive: true });
  const journal = createJournalStore(dataDirectory);
  try {
    const records = await loadAudits(journal, { gateway: false });
    const finished = records.filter(isFinished);
    if (options.status) {
      const labeled = finished.filter((record) => record.label !== undefined).length;
      console.log(`finished runs: ${finished.length}; labeled: ${labeled}; unlabeled: ${finished.length - labeled}`);
      return 0;
    }

    // One named run: label it without a prompt, or refuse it if it is still moving.
    // 指定一个 Run：不经提示直接标注；若它还在进行中则拒绝。
    if (options.run !== undefined) {
      const record = records.find((item) => item.runId === options.run || item.runId.startsWith(options.run));
      if (record === undefined) {
        console.error(`Unknown run: ${options.run}`);
        return 1;
      }
      if (!isFinished(record)) {
        console.error(`Refusing to label a running run: ${record.runId} is ${record.status}. Only a finished run can be labeled.`);
        return 1;
      }
      if (options.verdict !== "pass" && options.verdict !== "fail") {
        console.error('--verdict must be "pass" or "fail".');
        return 1;
      }
      console.log(blindLabelCard(record));
      if (options.dryRun) {
        console.log(`dry-run: would label ${record.runId} ${options.verdict}: ${options.reason ?? ""}`);
        return 0;
      }
      await labelRun(journal, record.runId, options.verdict, options.reason ?? "");
      console.log(`labeled ${record.runId} ${options.verdict}${options.reason ? `: ${options.reason}` : ""}`);
      return 0;
    }

    const unlabeled = selectUnlabeled(records);
    if (unlabeled.length === 0) {
      console.log("Every finished run is labeled.");
      return 0;
    }
    if (options.dryRun) {
      for (const record of unlabeled) console.log(`${blindLabelCard(record)}\n`);
      console.log(`dry-run: ${unlabeled.length} finished run(s) unlabeled; nothing written.`);
      return 0;
    }

    // Interactive: one card, one answer line. Lines are buffered as they arrive, so a piped
    // batch of answers (one per card) is consumed in order instead of being dropped while
    // the previous label is being written.
    // 交互式：一张卡，一行回答。到达的行会进入缓冲，因此通过管道一次喂入的一批回答（每张卡一行）
    // 会按顺序被消费，而不是在上一条标注写入期间丢失。
    const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
    const pending = [];
    const waiters = [];
    let closed = false;
    lines.on("line", (line) => {
      const waiter = waiters.shift();
      if (waiter !== undefined) waiter(line);
      else pending.push(line);
    });
    lines.on("close", () => {
      closed = true;
      for (const waiter of waiters.splice(0)) waiter(undefined);
    });
    const nextAnswer = () => (pending.length > 0 ? Promise.resolve(pending.shift()) : closed ? Promise.resolve(undefined) : new Promise((resolve) => waiters.push(resolve)));
    let written = 0;
    try {
      for (const record of unlabeled) {
        console.log(blindLabelCard(record));
        process.stdout.write("verdict (pass|fail|skip) + one-line reason: ");
        const answer = await nextAnswer();
        // A terminal echoes the owner's Enter; a pipe does not, so the result would share the prompt's line.
        // 终端会回显所有者按下回车；管道不会，于是结果会和提示挤在同一行。
        if (!process.stdin.isTTY) console.log("");
        if (answer === undefined) {
          console.log("\nNo answer; stopping.");
          break;
        }
        const parsed = parseAnswer(answer);
        if (parsed === undefined) {
          console.log("Unreadable answer; skipping this run.");
          continue;
        }
        if (parsed === "skip") {
          console.log(`skipped ${record.runId}`);
          continue;
        }
        await labelRun(journal, record.runId, parsed.verdict, parsed.reason);
        written += 1;
        console.log(`labeled ${record.runId} ${parsed.verdict}${parsed.reason ? `: ${parsed.reason}` : ""}`);
      }
    } finally {
      lines.close();
    }
    console.log(`Labeled ${written} run(s).`);
    return 0;
  } finally {
    journal.close?.();
  }
}

const invokedDirectly = process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url;
if (invokedDirectly) {
  process.exitCode = await main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  });
}

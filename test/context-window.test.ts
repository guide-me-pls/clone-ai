import assert from "node:assert/strict";
import test from "node:test";

import type { AgentMessage } from "../src/agent/loop.ts";
import {
  COMPACTION_PREAMBLE,
  compactTranscript,
  compressForSummary,
  contextLevels,
  contextPressure,
  estimateChars,
} from "../src/main-agent/context-window.ts";

const levels = contextLevels({ contextWindow: 200_000, maxOutputTokens: 20_000 });

test("contextLevels defaults to the full window without subtracting an output reserve", () => {
  const full = contextLevels({ contextWindow: 1_000_000 });
  assert.equal(full.effectiveWindow, 1_000_000);
  assert.equal(full.compactAt, 850_000);
  assert.equal(full.warnAt, 830_000);
  assert.equal(full.blockedAt, 997_000);
  const reserved = contextLevels({ contextWindow: 1_000_000, maxOutputTokens: 16_000 });
  assert.equal(reserved.effectiveWindow, 984_000);
  assert.equal(reserved.compactAt, Math.round(984_000 * 0.85));
});

test("context levels derive from the window, output reserve, and fraction", () => {
  // Default compaction target is 85% of the effective window: 180k * 0.85 = 153k.
  // 默认压缩目标是有效窗口的 85%：180k * 0.85 = 153k。
  assert.equal(levels.effectiveWindow, 180_000);
  assert.equal(levels.compactAt, 153_000);
  assert.equal(levels.warnAt, 133_000);
  assert.equal(levels.blockedAt, 177_000);
});

test("context levels compact at 85% of the resolved window", () => {
  // Default is 85% of the model's full maximum window.
  // 默认是模型最大窗口的 85%。
  const million = contextLevels({ contextWindow: 1_000_000 });
  assert.equal(million.effectiveWindow, 1_000_000);
  assert.equal(million.compactAt, 850_000);
  assert.equal(contextPressure(849_999, million), "warn");
  assert.equal(contextPressure(850_000, million), "compact");
  // Explicit output reserve is still honored when a caller asks for one.
  // 调用方显式指定输出预留时仍会扣除。
  assert.equal(contextLevels({ contextWindow: 1_000_000, maxOutputTokens: 20_000 }).compactAt, 833_000);
  assert.equal(contextLevels({ contextWindow: 128_000 }).compactAt, 108_800);
});

test("a small window still gets positive levels", () => {
  const small = contextLevels({ contextWindow: 8_000, maxOutputTokens: 20_000 });
  assert.equal(small.effectiveWindow, 1);
  assert.ok(small.compactAt >= 1 && small.warnAt >= 1 && small.blockedAt >= 1);
});

test("pressure classifies against the three levels", () => {
  assert.equal(contextPressure(1_000, levels), "normal");
  assert.equal(contextPressure(133_000, levels), "warn");
  assert.equal(contextPressure(153_000, levels), "compact");
  assert.equal(contextPressure(177_000, levels), "blocked");
});

test("compaction keeps the system prompt and the newest messages verbatim", () => {
  const messages: AgentMessage[] = [{ role: "system", content: "system" }];
  for (let index = 0; index < 20; index += 1) {
    messages.push({ role: "user", content: `question ${index} ${"x".repeat(400)}` });
    messages.push({ role: "assistant", content: `answer ${index} ${"y".repeat(400)}` });
  }
  const outcome = compactTranscript(messages, { estimatedTokens: 4_000 });
  assert.equal(outcome.messages[0]!.role, "system");
  assert.equal(outcome.messages[0]!.content, "system");
  assert.ok(outcome.messages.some((message) => typeof message.content === "string" && message.content.includes("compacted deterministically")));
  const last = outcome.messages[outcome.messages.length - 1]!;
  assert.match(String(last.content), /answer 19/);
  assert.ok(outcome.droppedMessages > 0);
  assert.equal(outcome.keptMessages, outcome.messages.length - 2);
});

test("compaction preserves the current turn when told to, even without a system prompt", () => {
  const messages: AgentMessage[] = [
    { role: "user", content: `old ${"x".repeat(2_000)}` },
    { role: "assistant", content: "old answer" },
    { role: "user", content: "current question" },
  ];
  const outcome = compactTranscript(messages, {
    estimatedTokens: 100,
    keepTailTokens: 1,
    preserveLast: 1,
  });
  assert.equal(outcome.messages.at(-1)?.content, "current question");
  assert.match(String(outcome.messages[0]?.content), /compacted deterministically/);
});


test("compaction keeps whole earlier turns while the tail budget has room", () => {
  // The backward walk stops at a user turn only once the budget is full.
  // 预算满了之后，回溯才在用户回合处停下。
  const messages: AgentMessage[] = [{ role: "system", content: "sys" }];
  for (const [name, fill] of [["U1", "a"], ["A1", "b"], ["U2", "c"], ["A2", "d"], ["U3", "e"], ["A3", "f"], ["U4", "g"], ["A4", "h"]] as const) {
    messages.push({ role: name.startsWith("U") ? "user" : "assistant", content: `${name} ${fill.repeat(400)}` });
  }
  const outcome = compactTranscript(messages);
  const kept = outcome.messages.map((message) => String(message.content));
  assert.ok(outcome.droppedMessages > 0);
  assert.ok(kept.some((content) => content.startsWith("A2 ")));
  assert.ok(kept.some((content) => content.startsWith("U3 ")));
});

test("the compacted summary keeps the request the model was working on", () => {
  // After a long stretch of tool traffic the dropped request, not the newest
  // dropped assistant line, is the goal the summary must carry.
  // 一长段工具调用之后，被丢掉的请求（而不是最新的被丢助手消息）才是摘要必须带上的目标。
  const messages: AgentMessage[] = [{ role: "system", content: "sys" }];
  for (let index = 1; index <= 6; index += 1) {
    messages.push({ role: "user", content: `HISTORY-U${index}: ${"o".repeat(390)}` });
    messages.push({ role: "assistant", content: `HISTORY-A${index}: ${"p".repeat(390)}` });
  }
  messages.push({ role: "user", content: "PREV_GOAL: migrate the payment module to the new ledger API and keep the tests green" });
  for (let index = 1; index <= 14; index += 1) {
    messages.push({ role: "assistant", content: null, toolCalls: [{ id: `c${index}`, name: "read_file", arguments: JSON.stringify({ path: `src/file${index}.ts` }) }] });
    messages.push({ role: "tool", toolCallId: `c${index}`, content: `result of c${index}: ${"x".repeat(1_500)}` });
  }
  messages.push({ role: "user", content: "NEW: and also update the docs for that migration" });
  const outcome = compactTranscript(messages);
  assert.ok(outcome.droppedMessages > 0);
  assert.match(outcome.summary, /PREV_GOAL: migrate the payment module/);
});

test("a dropped line that fills the summary limit exactly is still kept", () => {
  // The summary fill walks the dropped lines newest-first and skips one only
  // when it would exceed the limit. A line that lands on the limit exactly
  // fits; refusing it would drop one more line of the compacted conversation
  // than the budget asks for.
  // 摘要填充从最新到最旧遍历被丢的行，只在会超出上限时才跳过。恰好落在上限上的那一行是放得下的；
  // 拒绝它会让被压缩的对话比预算要求的再多丢一行。
  // "- " + 97 characters = a 99-character line; two of them cost 100 + 100 = 200.
  // "- " 加 97 个字符 = 99 字符的一行；两行共占 100 + 100 = 200。
  // Assistant lines keep the fixture free of a user goal, so the working
  // state block does not consume the excerpt budget under test.
  // 用助手行使夹具不含用户目标，被测的摘录预算不会被工作状态块占用。
  const line = (tag: string): AgentMessage => ({ role: "assistant", content: `${tag} ${"x".repeat(97 - tag.length - 1)}` });
  const outcome = compactTranscript([
    { role: "system", content: "sys" },
    line("OLDEST"),
    line("EXACT-FIT"),
    line("NEWEST-DROPPED"),
    { role: "assistant", content: "current question" },
  ], { estimatedTokens: 100, keepTailTokens: 1, summaryChars: 200 });
  assert.equal(outcome.droppedMessages, 3);
  assert.equal(outcome.keptMessages, 1);
  assert.match(outcome.summary, /^- EXACT-FIT /m);
  assert.match(outcome.summary, /^- NEWEST-DROPPED /m);
  assert.doesNotMatch(outcome.summary, /OLDEST/);
  assert.ok(outcome.summary.length <= COMPACTION_PREAMBLE.length + 1 + 200);
});

test("summaries are bounded and redact nothing incorrectly", () => {
  const messages: AgentMessage[] = [{ role: "system", content: "s" }];
  for (let index = 0; index < 50; index += 1) {
    messages.push({ role: "user", content: `line ${index} ${"z".repeat(1_000)}` });
  }
  const outcome = compactTranscript(messages, { estimatedTokens: 200, summaryChars: 500, excerptChars: 100 });
  assert.ok(outcome.summary.length <= 500 + COMPACTION_PREAMBLE.length + 2);
  assert.ok(outcome.summary.split("\n").length <= 52);
});

test("the summary collapses whitespace and caps each excerpt", () => {
  const message: AgentMessage = { role: "user", content: `a\n\n  b   ${"c".repeat(200)}` };
  const text = compressForSummary(message, 50);
  assert.ok(text.length <= 50);
  assert.equal(text.includes("\n"), false);
});

test("the char estimate covers text, images, and tool arguments", () => {
  const messages: AgentMessage[] = [
    { role: "user", content: [{ type: "text", text: "hello" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] },
    { role: "assistant", content: null, toolCalls: [{ id: "1", name: "read_file", arguments: '{"path":"a"}' }] },
  ];
  assert.ok(estimateChars(messages) >= 5 + 26 + 9 + 12);
});

test("compaction records changed files and failed checks in a working state", () => {
  const messages: AgentMessage[] = [
    { role: "system", content: "system" },
    { role: "user", content: "Fix the payment parser" },
    { role: "assistant", content: null, toolCalls: [{ id: "w1", name: "write_file", arguments: JSON.stringify({ path: "src/payment.ts", content: "export const ok = false;\n" }) }] },
    { role: "tool", toolCallId: "w1", content: "Wrote src/payment.ts." },
    { role: "assistant", content: null, toolCalls: [{ id: "t1", name: "run_tests", arguments: JSON.stringify({ paths: ["test/payment.test.ts"] }) }] },
    { role: "tool", toolCallId: "t1", content: "node --test test/payment.test.ts\nexit 1\n2 tests failed" },
    { role: "user", content: "Keep the public API stable." },
    { role: "assistant", content: "Still working." },
  ];
  const outcome = compactTranscript(messages, { estimatedTokens: 200, keepTailTokens: 1, summaryChars: 1_200 });

  assert.match(outcome.summary, /Working state \(deterministic/);
  assert.match(outcome.summary, /src\/payment\.ts/);
  assert.match(outcome.summary, /run_tests\(test\/payment\.test\.ts\)/);
  assert.match(outcome.summary, /2 tests failed/);
  assert.match(outcome.summary, /Keep the public API stable\./);
  assert.ok(outcome.summary.length <= COMPACTION_PREAMBLE.length + 1_200 + 2);
});

test("working state survives a second compaction and a newer write clears stale failures", () => {
  const first: AgentMessage[] = [
    { role: "system", content: "system" },
    { role: "user", content: "Fix the payment parser" },
    { role: "assistant", content: null, toolCalls: [{ id: "w1", name: "edit_file", arguments: JSON.stringify({ path: "src/payment.ts", old_text: "a", new_text: "b" }) }] },
    { role: "tool", toolCallId: "w1", content: "Edited src/payment.ts." },
    { role: "assistant", content: null, toolCalls: [{ id: "t1", name: "run_check", arguments: JSON.stringify({ name: "unit" }) }] },
    { role: "tool", toolCallId: "t1", content: "unit: 1 failed\nexit 1" },
    { role: "assistant", content: "Continuing." },
  ];
  const firstOutcome = compactTranscript(first, { estimatedTokens: 100, keepTailTokens: 1, summaryChars: 900 });
  assert.match(firstOutcome.summary, /src\/payment\.ts/);
  assert.match(firstOutcome.summary, /run_check\(unit\)/);
  const filler: AgentMessage[] = [];
  for (let index = 0; index < 12; index += 1) {
    filler.push({ role: "user", content: `filler ${index} ${"z".repeat(300)}` });
    filler.push({ role: "assistant", content: `acknowledged ${index} ${"y".repeat(300)}` });
  }
  const secondOutcome = compactTranscript([...firstOutcome.messages, ...filler, { role: "assistant", content: "latest" }], {
    estimatedTokens: 100,
    keepTailTokens: 1,
    summaryChars: 900,
  });
  assert.match(secondOutcome.summary, /Working state \(deterministic/);
  assert.match(secondOutcome.summary, /src\/payment\.ts/);
  assert.match(secondOutcome.summary, /run_check\(unit\)/);

  const afterWrite = compactTranscript([
    ...secondOutcome.messages,
    { role: "assistant", content: null, toolCalls: [{ id: "w2", name: "write_file", arguments: JSON.stringify({ path: "src/other.ts", content: "export {};\n" }) }] },
    { role: "tool", toolCallId: "w2", content: "Wrote src/other.ts." },
    { role: "assistant", content: "Done." },
  ], { estimatedTokens: 100, keepTailTokens: 1, summaryChars: 900 });
  assert.doesNotMatch(afterWrite.summary, /run_check\(unit\)/);
  assert.match(afterWrite.summary, /src\/other\.ts/);
});

test("a passing check replaces an earlier failure in the working state", () => {
  const outcome = compactTranscript([
    { role: "system", content: "system" },
    { role: "user", content: "Make the check pass" },
    { role: "assistant", content: null, toolCalls: [{ id: "t1", name: "run_tests", arguments: JSON.stringify({ paths: ["test/a.test.ts"] }) }] },
    { role: "tool", toolCallId: "t1", content: "exit 1\n1 failed" },
    { role: "assistant", content: null, toolCalls: [{ id: "t2", name: "run_tests", arguments: JSON.stringify({ paths: ["test/a.test.ts"] }) }] },
    { role: "tool", toolCallId: "t2", content: "exit 0\n0 failed" },
    { role: "assistant", content: "Done." },
  ], { estimatedTokens: 100, keepTailTokens: 1, summaryChars: 900 });
  assert.doesNotMatch(outcome.summary, /Failed checks:/);
});

test("working state is trimmed when summaryChars is tight", () => {
  const outcome = compactTranscript([
    { role: "system", content: "system" },
    { role: "user", content: `Fix ${"the payment parser ".repeat(20)}` },
    { role: "assistant", content: null, toolCalls: [{ id: "w1", name: "write_file", arguments: JSON.stringify({ path: `src/${"very-long-".repeat(10)}file.ts`, content: "x" }) }] },
    { role: "tool", toolCallId: "w1", content: "Wrote." },
    { role: "assistant", content: null, toolCalls: [{ id: "t1", name: "run_tests", arguments: JSON.stringify({ paths: ["test/a.test.ts"] }) }] },
    { role: "tool", toolCallId: "t1", content: `exit 1\n${"failure ".repeat(80)}` },
    { role: "assistant", content: "Done." },
  ], { estimatedTokens: 100, keepTailTokens: 1, summaryChars: 200 });
  assert.ok(outcome.summary.length <= COMPACTION_PREAMBLE.length + 200 + 2);
  assert.ok(outcome.summary.length > 0);
});

// In the doc_translate replay the Main Agent only read files before the second
// compaction. The first compaction kept the request as an excerpt line; the
// second saw no user message and no writes, so the task statement vanished and
// the agent said the instruction was unclear. The goal must survive repeated
// compactions.
// doc_translate 回放中，主 Agent 在第二次压缩前只做了读取。第一次压缩把请求保留为摘录行；
// 第二次既没有用户消息也没有写入，任务说明因此消失，Agent 说指令不明确。目标必须在多次
// 压缩后仍然保留。
test("a repeated compaction without writes keeps the user's goal", () => {
  const goal = "Refactor the manual runtime: read TASK_SPEC.md and implement AC-1 to AC-14.";
  const first: AgentMessage[] = [
    { role: "system", content: "system" },
    { role: "user", content: goal },
  ];
  for (let index = 0; index < 20; index += 1) {
    first.push({ role: "assistant", content: null, toolCalls: [{ id: `r${index}`, name: "read_file", arguments: JSON.stringify({ path: `src/file${index}.ts` }) }] });
    first.push({ role: "tool", toolCallId: `r${index}`, content: `content ${index} ${"x".repeat(3_000)}` });
  }
  const firstOutcome = compactTranscript(first, { estimatedTokens: 80_000, summaryChars: 1_200 });
  assert.match(firstOutcome.summary, /Goal: .*Refactor the manual runtime/);

  const second: AgentMessage[] = [...firstOutcome.messages];
  for (let index = 0; index < 20; index += 1) {
    second.push({ role: "assistant", content: null, toolCalls: [{ id: `s${index}`, name: "read_file", arguments: JSON.stringify({ path: `src/more${index}.ts` }) }] });
    second.push({ role: "tool", toolCallId: `s${index}`, content: `more ${index} ${"y".repeat(3_000)}` });
  }
  const secondOutcome = compactTranscript(second, { estimatedTokens: 80_000, summaryChars: 1_200 });
  assert.match(secondOutcome.summary, /Working state \(deterministic/);
  assert.match(secondOutcome.summary, /Goal: .*Refactor the manual runtime/);
});

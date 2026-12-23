// Pure Pi --mode json stream summarizer for long-horizon diagnostics (issue #99).
// 纯函数：把 Pi `--mode json` 输出压缩成可入库的诊断轨迹（去掉 base64 图片体，保留文字与用量）。

export function compactPiContent(content) {
  if (!Array.isArray(content)) return content;
  return content.map((block) => {
    if (block && block.type === "image") {
      const bytes = typeof block.data === "string" ? Buffer.byteLength(block.data, "base64") : 0;
      return { type: "image", mimeType: block.mimeType ?? "image/jpeg", dataBytes: bytes };
    }
    return block;
  });
}

export function compactPiEvent(event) {
  if (!event || typeof event !== "object") return event;
  const { messages: _messages, toolResults: _toolResults, ...rest } = event;
  const out = { ...rest };
  if (out.message && typeof out.message === "object") {
    const { thinkingSignature: _sig, ...msgRest } = out.message;
    const content = Array.isArray(msgRest.content)
      ? compactPiContent(msgRest.content).map((block) => {
          if (block && block.type === "thinking" && typeof block.thinking === "string" && block.thinking.length > 3000) {
            return { ...block, thinking: `${block.thinking.slice(0, 3000)}...[truncated]` };
          }
          return block;
        })
      : msgRest.content;
    out.message = { ...msgRest, content };
  }
  if (out.result && typeof out.result === "object") {
    const { structuredContent: _sc, ...resultRest } = out.result;
    out.result = { ...resultRest, content: compactPiContent(out.result.content) };
  }
  return out;
}

export function parsePiJsonStream(stdoutText, stderrText = "") {
  const events = [];
  let unparsedLines = 0;
  for (const line of String(stdoutText).split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      events.push(JSON.parse(trimmed));
    } catch {
      unparsedLines += 1;
    }
  }
  const assistantTexts = [];
  const thinkingTexts = [];
  const stopReasons = [];
  const usages = [];
  const toolResults = [];
  let turnCount = 0;
  let compactionCount = 0;
  for (const event of events) {
    if (event.type === "turn_end") turnCount += 1;
    if (event.type === "compaction_start" || event.type === "compaction_end") compactionCount += 1;
    if (event.type === "message_end" && event.message?.role === "assistant") {
      const blocks = Array.isArray(event.message.content) ? event.message.content : [];
      const text = blocks.filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n").trim();
      const thinking = blocks.filter((b) => b.type === "thinking").map((b) => b.thinking ?? b.text ?? "").join("\n").trim();
      if (text) assistantTexts.push(text);
      if (thinking) thinkingTexts.push(thinking.length > 600 ? `${thinking.slice(0, 600)}...` : thinking);
      if (event.message.stopReason) stopReasons.push(event.message.stopReason);
      if (event.message.usage) {
        const u = event.message.usage;
        usages.push({ input: u.input ?? null, output: u.output ?? null, cacheRead: u.cacheRead ?? null, cacheWrite: u.cacheWrite ?? null });
      }
    }
    if (event.type === "tool_execution_end") {
      const blocks = Array.isArray(event.result?.content) ? event.result.content : [];
      const images = blocks.filter((b) => b.type === "image");
      toolResults.push({
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        isError: event.isError === true,
        durationMs: event.durationMs ?? null,
        imageCount: images.length,
        imageMimeTypes: images.map((img) => img.mimeType ?? null),
        text: blocks.filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n").slice(0, 600),
      });
    }
  }
  return {
    mode: "json",
    eventCount: events.length,
    unparsedLines,
    turnCount,
    compactionEventCount: compactionCount,
    stopReasons,
    usages,
    assistantTexts,
    thinkingTexts,
    toolResults,
    stderrTail: String(stderrText).slice(-2000),
  };
}

/**
 * Minimal Server-Sent Events reader for provider streams: yields each `data:`
 * payload line and ignores comments and other fields.
 *
 * 面向 Provider 流的最小 Server-Sent Events 读取器：产出每个 `data:` 负载行，忽略注释
 * 与其它字段。
 */
export async function readSseData(
  response: Response,
  onData: (data: string) => void,
): Promise<void> {
  if (response.body === null) throw new Error("The provider returned no stream.");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const handleLine = (raw: string): void => {
    const line = raw.trim();
    if (line.length === 0 || line.startsWith(":")) return;
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (data.length > 0) onData(data);
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      handleLine(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
    }
  }
  buffer += decoder.decode();
  if (buffer.trim().length > 0) handleLine(buffer);
}

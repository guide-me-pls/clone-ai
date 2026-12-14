export function replayReports(events) {
  const memo = new Map();
  const output = [];
  for (const event of events) {
    if (event.type === "clear") memo.delete(event.key);
    if (event.type !== "read") continue;
    if (!memo.has(event.key)) memo.set(event.key, event.value);
    output.push(memo.get(event.key));
  }
  return output;
}

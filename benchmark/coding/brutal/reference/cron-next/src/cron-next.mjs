function parseField(text, min, max) {
  const values = new Set();
  for (const part of text.split(",")) {
    let match;
    if ((match = /^\*\/(\d+)$/.exec(part)) !== null) {
      const step = Number(match[1]);
      if (step <= 0) return null;
      for (let value = min; value <= max; value += step) values.add(value);
    } else if (part === "*") {
      for (let value = min; value <= max; value += 1) values.add(value);
    } else if ((match = /^(\d+)-(\d+)\/(\d+)$/.exec(part)) !== null) {
      const [start, end, step] = [Number(match[1]), Number(match[2]), Number(match[3])];
      if (step <= 0) return null;
      for (let value = start; value <= end; value += step) values.add(value);
    } else if ((match = /^(\d+)-(\d+)$/.exec(part)) !== null) {
      for (let value = Number(match[1]); value <= Number(match[2]); value += 1) values.add(value);
    } else if ((match = /^(\d+)$/.exec(part)) !== null) {
      values.add(Number(match[1]));
    } else return null;
  }
  for (const value of values) if (value < min || value > max) return null;
  return values;
}

export function nextRuns(expression, fromISO, count) {
  const fields = String(expression).trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const minutes = parseField(fields[0], 0, 59);
  const hours = parseField(fields[1], 0, 23);
  const days = parseField(fields[2], 1, 31);
  const months = parseField(fields[3], 1, 12);
  const weekdays = parseField(fields[4], 0, 7);
  if (!minutes || !hours || !days || !months || !weekdays) return null;
  const dows = new Set([...weekdays].map((value) => (value === 7 ? 0 : value)));
  const domStar = fields[2] === "*";
  const dowStar = fields[4] === "*";
  const start = new Date(fromISO);
  if (Number.isNaN(start.getTime())) return null;
  const out = [];
  for (let step = 1; step <= 600000 && out.length < count; step += 1) {
    const t = new Date(start.getTime() + step * 60000);
    if (!months.has(t.getUTCMonth() + 1)) continue;
    const dom = t.getUTCDate();
    const dow = t.getUTCDay();
    const dayMatch = domStar && dowStar ? true : domStar ? dows.has(dow) : dowStar ? days.has(dom) : days.has(dom) || dows.has(dow);
    if (!dayMatch) continue;
    if (!hours.has(t.getUTCHours())) continue;
    if (!minutes.has(t.getUTCMinutes())) continue;
    out.push(t.toISOString());
  }
  return out.length === count ? out : null;
}

function parseField(text, min, max) {
  if (text === "*") { const all = new Set(); for (let v = min; v <= max; v += 1) all.add(v); return all; }
  const set = new Set();
  for (const part of text.split(",")) {
    let match;
    if ((match = /^\*\/(\d+)$/.exec(part)) !== null) for (let v = min; v <= max; v += Number(match[1])) set.add(v);
    else if ((match = /^(\d+)-(\d+)$/.exec(part)) !== null) for (let v = Number(match[1]); v <= Number(match[2]); v += 1) set.add(v);
    else if ((match = /^(\d+)$/.exec(part)) !== null) set.add(Number(match[1]));
    else return null;
  }
  return set;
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
    const dayMatch = domStar && dowStar ? true : domStar ? dows.has(dow) : dowStar ? days.has(dom) : days.has(dom) && dows.has(dow);
    if (!dayMatch || !hours.has(t.getUTCHours()) || !minutes.has(t.getUTCMinutes())) continue;
    out.push(t.toISOString());
  }
  return out.length === count ? out : null;
}

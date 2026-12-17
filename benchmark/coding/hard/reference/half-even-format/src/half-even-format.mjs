export function roundHalfEven(value, digits) {
  const match = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(String(value).trim());
  if (!match) throw new Error("invalid decimal");
  const negative = match[1] === "-";
  const intPart = match[2];
  const fracPart = match[3] ?? "";
  const all = intPart + fracPart.padEnd(digits + 1, "0");
  const keepLength = intPart.length + digits;
  const keep = all.slice(0, keepLength);
  const next = all[keepLength] ?? "0";
  const rest = all.slice(keepLength + 1);
  let roundUp = false;
  if (next > "5") roundUp = true;
  else if (next === "5") roundUp = /[1-9]/.test(rest) || Number(keep[keep.length - 1]) % 2 === 1;
  const out = keep.split("").map(Number);
  if (roundUp) {
    let index = out.length - 1;
    while (index >= 0) {
      out[index] += 1;
      if (out[index] < 10) break;
      out[index] = 0;
      index -= 1;
    }
    if (index < 0) out.unshift(1);
  }
  let text = out.join("");
  const intLength = text.length - digits;
  const intText = intLength <= 0 ? "0" : text.slice(0, intLength).replace(/^0+(?=\d)/, "");
  const fracText = digits > 0 ? text.slice(Math.max(0, intLength)) : "";
  const zero = /^0+$/.test(intText) && /^0*$/.test(fracText);
  return `${negative && !zero ? "-" : ""}${intText}${digits > 0 ? "." + fracText : ""}`;
}

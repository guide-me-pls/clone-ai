// Shared deterministic helpers for OSWorld-style v2 fixtures, reference solvers, and graders.
import { createHash, createHmac } from "node:crypto";
import { serializeCsv, parseCsv, formatCsvCell } from "../../osworld-style/lib/formats.mjs";

export { serializeCsv, parseCsv, formatCsvCell };

export function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function hmacSha256Hex(secret, value) {
  return createHmac("sha256", secret).update(value).digest("hex");
}

export function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}

// Mulberry32 PRNG: deterministic fixtures across Node versions and platforms.
export function makeRng(seed) {
  let state = seed >>> 0;
  return function next() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function rngInt(rng, min, maxInclusive) {
  return min + Math.floor(rng() * (maxInclusive - min + 1));
}

export function rngPick(rng, items) {
  return items[Math.floor(rng() * items.length)];
}

// Parse a base-10 decimal string into integer units of 10^scale (exact, no float).
export function decimalToScaled(raw, scale) {
  const text = String(raw).trim();
  const match = text.match(/^([+-]?)(\d*)(?:\.(\d*))?$/);
  if (!match || (match[2] === "" && (match[3] ?? "") === "")) throw new Error(`invalid decimal: ${raw}`);
  const sign = match[1] === "-" ? -1n : 1n;
  const whole = BigInt(match[2] || "0");
  const frac = match[3] ?? "";
  const digits = BigInt(frac || "0");
  const denominator = 10n ** BigInt(frac.length);
  const numerator = whole * denominator + digits;
  return sign * divHalfUp(numerator * 10n ** BigInt(scale), denominator);
}

// Half-up division p/q with q > 0: ties round away from zero (exact formula stated in prompts).
export function divHalfUp(numerator, denominator) {
  const n = BigInt(numerator);
  const d = BigInt(denominator);
  if (d <= 0n) throw new Error("denominator must be positive");
  if (n >= 0n) return (2n * n + d) / (2n * d);
  return -((2n * -n + d) / (2n * d));
}

// Convert scaled BigInt units of 10^scale to fixed-decimal string with `places` decimals (scale === places).
export function scaledToFixed(units, places) {
  const factor = 10n ** BigInt(places);
  const neg = units < 0n;
  const abs = neg ? -units : units;
  const whole = abs / factor;
  const frac = String(abs % factor).padStart(places, "0");
  return `${neg ? "-" : ""}${whole}.${frac}`;
}

export function centsString(centsBigInt) {
  return scaledToFixed(BigInt(centsBigInt), 2);
}

export function groupBy(rows, keyFn) {
  const map = new Map();
  for (const row of rows) {
    const key = keyFn(row);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(row);
  }
  return map;
}

export function sumBig(values, selector = (v) => v) {
  let total = 0n;
  for (const v of values) total += BigInt(selector(v));
  return total;
}

export function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

// Latin-1 encoder (Node Buffer supports 'latin1' natively for writing mixed-encoding shards).
export function encodeBuffer(text, encoding) {
  if (encoding === "utf8-bom") return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, "utf8")]);
  if (encoding === "latin1") return Buffer.from(text, "latin1");
  return Buffer.from(text, "utf8");
}

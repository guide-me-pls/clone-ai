// Task specs 1-8 for OSWorld-style v2. Each exposes buildFixtures() and computeSolution().
import {
  parseCsv, serializeCsv, makeRng, rngInt, rngPick, decimalToScaled, divHalfUp, scaledToFixed,
  groupBy, sumBig, compareCodeUnits, encodeBuffer, sha256Hex, canonicalJson,
} from "./util.mjs";
import { buildTaskSpec } from "./task-common.mjs";

function simpleSpec(raw, computeFn) {
  return () => {
    const built = computeFn();
    return buildTaskSpec({
      id: raw.id,
      category: raw.category,
      difficulty: raw.difficulty,
      bucket: raw.bucket,
      tags: raw.tags,
      instructionBody: raw.instructionBody,
      setupFiles: built.setupFiles,
      deliverables: built.deliverables,
      expectedContents: built.expectedContents,
      computeSolution: built.computeSolution,
    });
  };
}

// 01: 40 shards, mixed encodings, quoted commas/newlines, version tie-break, FX half-up, category cross-foot.
export const spec01 = simpleSpec({
  id: "osws2-01-ledger-fx-shards",
  category: "spreadsheet-reconciliation",
  difficulty: "L4",
  bucket: "boundary",
  tags: ["40-shards", "mixed-encodings", "csv-quoted-newlines", "version-dedup", "fx-half-up", "reconciliation"],
  instructionBody: [
    "Finance needs a deduplicated USD ledger export across 40 CSV shards, with per-category detail files reconciling to a summary and cross-check JSON.",
    "Inputs: `incoming/shard_01.csv` .. `shard_40.csv` (21,500 rows total). Encodings: shard numbers divisible by 5 (05,10,15,20,25,30,35,40) are **Latin-1 / ISO-8859-1**; all other shards are UTF-8, some prefixed with a UTF-8 BOM (`\\uFEFF`) which you must strip. Line endings may be LF or CRLF. `product` contains quoted commas, double-quotes, and embedded newlines — parse with a real CSV parser.",
    "Deduplication & filtering:",
    "- Deduplicate by `order_id` across ALL shards keeping the row with highest integer `version`; tie-break by lexically latest `updated_at` string; if still tied, highest exact decimal `unit_price`.",
    "- After deduplication, keep ONLY rows with `status == SETTLED` (exclude `CANCELLED` and `PENDING`).",
    "- Convert each settled row to USD: `usd_cents = round_half_up(qty * unit_price * fx_rate * 100)` using EXACT decimal arithmetic (not float): `fx_rate` comes from `config/fx_rates.json` (multiply unit_price and qty exactly, convert to cents = *100, then round half-up to integer cents — ties away from zero).",
    "Deliverables (4 CSV/JSON files; CSV rules in Negative constraints apply to .csv files):",
    "1. `out/details_hardware.csv`, 2. `out/details_services.csv`, 3. `out/details_software.csv` — three detail CSVs, each header `order_id,category,currency,unit_price_usd,total_usd` where `unit_price_usd` is `round_half_up(unit_price * fx_rate, 2)` and `total_usd` is `round_half_up(qty * unit_price * fx_rate, 2)` formatted to exactly 2 decimals, rows sorted by `order_id` ascending, containing ONLY settled orders whose `category` is respectively `Hardware` (for details_hardware), `Services` (for details_services), `Software` (for details_software).",
    "4. `out/reconciliation.json` — UTF-8 JSON object (key order not graded by byte hash? NO: it IS byte-hash graded, so serialize EXACTLY in this key order with 2-space indent and trailing newline `JSON.stringify(obj, null, 2) + '\\n'`) with exact keys in this order: `settled_order_count` (int, settled orders across ALL categories), `deduped_order_count` (int, distinct order_id after dedup before status filter), `hardware_total_usd` (string, 2-dec sum of `total_usd` in details_hardware.csv), `services_total_usd` (string, sum in details_services), `software_total_usd` (string, sum in details_software), `three_category_sum_usd` (string, sum of the three 2-dec category sums), `all_settled_usd_total` (string, 2-dec sum of `total_usd` over ALL 5 categories including Logistics and Support — must NOT equal three_category_sum_usd!).",
  ].join("\n\n"),
}, () => {
  const rng = makeRng(20260101);
  const cats = ["Hardware", "Software", "Services", "Support", "Logistics"];
  const currencies = ["USD", "EUR", "GBP", "JPY"];
  const rates = { USD: "1", EUR: "1.0855", GBP: "1.2742", JPY: "0.006612" };
  const products = ['Dock "Pro, 4K"', "Keyboard, RGB\nQMK", 'Monitor 27"', "Câble USB-C", "Stand Alumínio", "Papeterie Élite"];
  const baseRows = [];
  for (let i = 1; i <= 20000; i += 1) {
    const cents = rngInt(rng, 50, 250000);
    baseRows.push({
      order_id: `ORD-${String(i).padStart(6, "0")}`,
      category: cats[i % cats.length],
      product: rngPick(rng, products),
      qty: String(rngInt(rng, 1, 12)),
      currency: currencies[i % currencies.length],
      unit_price: `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`,
      status: i % 23 === 0 ? "CANCELLED" : i % 31 === 0 ? "PENDING" : "SETTLED",
      updated_at: `2026-03-${String(rngInt(rng, 1, 28)).padStart(2, "0")}T${String(rngInt(rng, 0, 23)).padStart(2, "0")}:00:00Z`,
      version: "1",
    });
  }
  for (let k = 0; k < 1500; k += 1) {
    const b = baseRows[rngInt(rng, 0, baseRows.length - 1)];
    const cents = rngInt(rng, 100, 90000);
    baseRows.push({
      ...b,
      unit_price: `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`,
      qty: String(rngInt(rng, 1, 20)),
      status: k % 9 === 0 ? "CANCELLED" : "SETTLED",
      updated_at: k % 4 === 0 ? b.updated_at : "2026-03-25T12:00:00Z",
      version: k % 4 === 0 ? "3" : String(rngInt(rng, 2, 5)),
    });
  }
  const header = ["order_id", "category", "product", "qty", "currency", "unit_price", "status", "updated_at", "version"];
  const setupFiles = { "config/fx_rates.json": Buffer.from(JSON.stringify({ base: "USD", rates }, null, 2) + "\n") };
  for (let shard = 0; shard < 40; shard += 1) {
    const slice = baseRows.filter((_, idx) => idx % 40 === shard);
    const enc = (shard + 1) % 5 === 0 ? "latin1" : (shard + 1) % 7 === 0 ? "utf8-bom" : "utf8";
    setupFiles[`incoming/shard_${String(shard + 1).padStart(2, "0")}.csv`] = encodeBuffer(serializeCsv(header, slice, { eol: shard % 2 === 0 ? "\n" : "\r\n" }), enc);
  }

  const byId = new Map();
  for (let shard = 0; shard < 40; shard += 1) {
    const n = shard + 1;
    const text = n % 5 === 0
      ? setupFiles[`incoming/shard_${String(n).padStart(2, "0")}.csv`].toString("latin1")
      : setupFiles[`incoming/shard_${String(n).padStart(2, "0")}.csv`].toString("utf8").replace(/^﻿/, "");
    for (const rec of parseCsv(text).records) {
      const prev = byId.get(rec.order_id);
      if (!prev || compareDedup(rec, prev) > 0) byId.set(rec.order_id, rec);
    }
  }
  function compareDedup(a, b) {
    if (Number(a.version) !== Number(b.version)) return Number(a.version) - Number(b.version);
    if (a.updated_at !== b.updated_at) return compareCodeUnits(a.updated_at, b.updated_at);
    const ca = decimalToScaled(a.unit_price, 2), cb = decimalToScaled(b.unit_price, 2);
    return ca < cb ? -1 : ca > cb ? 1 : 0;
  }
  const settled = [...byId.values()].filter((r) => r.status === "SETTLED").sort((a, b) => compareCodeUnits(a.order_id, b.order_id));
  const enriched = settled.map((r) => {
    const fxMicro = decimalToScaled(rates[r.currency], 6);
    const priceCents = divHalfUp(decimalToScaled(r.unit_price, 2) * fxMicro, 10000n); // price (scale2) * fx (scale6) / 100 = cents? Let's be exact below.
    // Exact: unit_price_usd = round_half_up(unit_price * rate) dollars -> cents = round_half_up(unit_price_cents * rate_scaled6 / 1_000_000)
    const unitUsdCents = divHalfUp(decimalToScaled(r.unit_price, 2) * fxMicro, 1_000_000n);
    const totalUsdCents = divHalfUp(decimalToScaled(r.qty, 0) * decimalToScaled(r.unit_price, 2) * fxMicro, 1_000_000n);
    void priceCents;
    return { r, unit: scaledToFixed(unitUsdCents, 2), total: scaledToFixed(totalUsdCents, 2), totalCents: totalUsdCents };
  });
  const detailCsv = (cat) => serializeCsv(["order_id", "category", "currency", "unit_price_usd", "total_usd"], enriched.filter((e) => e.r.category === cat).map((e) => [e.r.order_id, e.r.category, e.r.currency, e.unit, e.total]));
  const sumCat = (cat) => scaledToFixed(sumBig(enriched.filter((e) => e.r.category === cat), (e) => e.totalCents), 2);
  const allSettled = scaledToFixed(sumBig(enriched, (e) => e.totalCents), 2);
  const reconObj = {
    settled_order_count: settled.length,
    deduped_order_count: byId.size,
    hardware_total_usd: sumCat("Hardware"),
    services_total_usd: sumCat("Services"),
    software_total_usd: sumCat("Software"),
    three_category_sum_usd: scaledToFixed(sumBig(["Hardware", "Services", "Software"].map(sumCat).map((s) => decimalToScaled(s, 2))), 2),
    all_settled_usd_total: allSettled,
  };
  return {
    setupFiles,
    deliverables: ["out/details_hardware.csv", "out/details_services.csv", "out/details_software.csv", "out/reconciliation.json"],
    expectedContents: {
      "out/details_hardware.csv": detailCsv("Hardware"),
      "out/details_services.csv": detailCsv("Services"),
      "out/details_software.csv": detailCsv("Software"),
      "out/reconciliation.json": `${JSON.stringify(reconObj, null, 2)}\n`,
    },
  };
});

// 02: FK integrity with duplicate invoices and sequential half-up discounts.
export const spec02 = simpleSpec({
  id: "osws2-02-fk-quarantine-discounts",
  category: "data-integrity",
  difficulty: "L4",
  bucket: "positive",
  tags: ["foreign-key", "duplicate-invoices", "quarantine-reasons", "sequential-half-up", "32k-rows"],
  instructionBody: [
    "Build a referentially clean paid-order ledger with orphan quarantine and sequential two-stage discount rounding.",
    "Inputs: `incoming/customers.csv` (`customer_id,segment,status,tier_discount_pct`), `incoming/orders.csv` (`order_id,customer_id,invoice_id,subtotal,discount_pct,status`), `incoming/invoices.csv` (`invoice_id,currency,amount`). `invoices.csv` contains repeated `invoice_id` rows: an `invoice_id` is non-USD if ANY row with that `invoice_id` has `currency != \"USD\"`.",
    "Rules in strict priority order per order row:",
    "1. If `customer_id` is missing from `customers.csv` -> quarantine row with reason `missing_customer` (regardless of status or invoice).",
    "2. Else if `status != \"paid\"` -> exclude silently (NOT in net_paid, NOT in quarantine).",
    "3. Else (customer exists AND status == \"paid\"): if `customer.status == \"blocked\"` -> exclude silently (NOT in net_paid, NOT in quarantine). If `invoice_id` is non-empty and not present in `invoices.csv` -> quarantine reason `missing_invoice`. Else if `invoice_id` is non-empty and has any non-USD invoice row -> quarantine reason `non_usd_invoice`.",
    "4. Surviving net-paid rows: compute net USD cents by applying discounts SEQUENTIALLY with half-up rounding after EACH step: `step1 = round_half_up(subtotal_cents * (100 - discount_pct) / 100)` (integer cents), then `net_cents = round_half_up(step1 * (100 - tier_discount_pct) / 100)` (integer cents). Do NOT combine percentages before rounding!",
    "Deliverables (4 CSVs):",
    "1. `out/net_paid.csv`: header `order_id,customer_id,segment,net_usd` (net_usd = net_cents/100 with 2 decimals), sorted by `order_id` ascending.",
    "2. `out/quarantine.csv`: header `order_id,customer_id,reason,subtotal` (original `subtotal` string verbatim), sorted by `order_id` ascending.",
    "3. `out/segment_totals.csv`: header `segment,net_order_count,net_total_usd` with exactly 3 rows in order `enterprise,smb,consumer` (sum of per-order rounded net_cents in that segment, 2 decimals).",
    "4. `out/reconciliation_summary.csv`: header `metric,value` with exactly 5 rows in exact order: `total_net_paid_rows` (integer row count of net_paid.csv), `total_quarantine_rows` (integer row count of quarantine.csv), `total_net_usd` (sum of all net_paid `net_usd` cents, 2 decimals), `sum_of_segment_totals_usd` (sum of the 3 segment `net_total_usd` values, 2 decimals — must equal total_net_usd), `missing_customer_count` (quarantine rows with reason `missing_customer`).",
  ].join("\n\n"),
}, () => {
  const rng = makeRng(20260202);
  const customers = [];
  for (let i = 1; i <= 3000; i += 1) {
    customers.push({ customer_id: `CUST-${String(i).padStart(5, "0")}`, segment: ["enterprise", "smb", "consumer"][i % 3], status: i % 37 === 0 ? "blocked" : "active", tier_discount_pct: ["0", "5", "10", "12"][i % 4] });
  }
  const orders = [];
  for (let i = 1; i <= 32000; i += 1) {
    orders.push({
      order_id: `SO-${String(i).padStart(7, "0")}`,
      customer_id: rng() < 0.04 ? `CUST-9${rngInt(rng, 1000, 9999)}` : `CUST-${String(rngInt(rng, 1, 3000)).padStart(5, "0")}`,
      invoice_id: rng() < 0.4 ? `INV-${String(rngInt(rng, 1, 16000)).padStart(7, "0")}` : "",
      subtotal: `${rngInt(rng, 10, 9000)}.${String(rngInt(rng, 0, 99)).padStart(2, "0")}`,
      discount_pct: ["0", "0", "5", "7", "15"][i % 5],
      status: ["open", "paid", "paid", "paid", "refunded"][i % 5],
    });
  }
  const invoices = [];
  for (let i = 1; i <= 16000; i += 1) {
    const cur = i % 11 === 0 ? "EUR" : "USD";
    invoices.push({ invoice_id: `INV-${String(i).padStart(7, "0")}`, currency: cur, amount: `${rngInt(rng, 10, 5000)}.00` });
    if (i % 13 === 0) invoices.push({ invoice_id: `INV-${String(i).padStart(7, "0")}`, currency: "USD", amount: "100.00" });
  }
  const custMap = new Map(customers.map((c) => [c.customer_id, c]));
  const nonUsdInv = new Set(invoices.filter((i) => i.currency !== "USD").map((i) => i.invoice_id));
  const invSet = new Set(invoices.map((i) => i.invoice_id));
  const netRows = [];
  const qRows = [];
  for (const o of orders) {
    const c = custMap.get(o.customer_id);
    if (!c) { qRows.push([o.order_id, o.customer_id, "missing_customer", o.subtotal]); continue; }
    if (o.status !== "paid") continue;
    if (c.status === "blocked") continue;
    if (o.invoice_id !== "" && !invSet.has(o.invoice_id)) { qRows.push([o.order_id, o.customer_id, "missing_invoice", o.subtotal]); continue; }
    if (o.invoice_id !== "" && nonUsdInv.has(o.invoice_id)) { qRows.push([o.order_id, o.customer_id, "non_usd_invoice", o.subtotal]); continue; }
    const step1 = divHalfUp(decimalToScaled(o.subtotal, 2) * (100n - BigInt(o.discount_pct)), 100n);
    const net = divHalfUp(step1 * (100n - BigInt(c.tier_discount_pct)), 100n);
    netRows.push({ row: [o.order_id, o.customer_id, c.segment, scaledToFixed(net, 2)], seg: c.segment, net });
  }
  netRows.sort((a, b) => compareCodeUnits(a.row[0], b.row[0]));
  qRows.sort((a, b) => compareCodeUnits(a[0], b[0]));
  const segOrder = ["enterprise", "smb", "consumer"];
  const segCsv = serializeCsv(["segment", "net_order_count", "net_total_usd"], segOrder.map((seg) => {
    const sub = netRows.filter((r) => r.seg === seg);
    return [seg, String(sub.length), scaledToFixed(sumBig(sub, (r) => r.net), 2)];
  }));
  const totalNet = sumBig(netRows, (r) => r.net);
  const reconCsv = serializeCsv(["metric", "value"], [
    ["total_net_paid_rows", String(netRows.length)],
    ["total_quarantine_rows", String(qRows.length)],
    ["total_net_usd", scaledToFixed(totalNet, 2)],
    ["sum_of_segment_totals_usd", scaledToFixed(totalNet, 2)],
    ["missing_customer_count", String(qRows.filter((r) => r[2] === "missing_customer").length)],
  ]);
  return {
    setupFiles: {
      "incoming/customers.csv": Buffer.from(serializeCsv(["customer_id", "segment", "status", "tier_discount_pct"], customers)),
      "incoming/orders.csv": Buffer.from(serializeCsv(["order_id", "customer_id", "invoice_id", "subtotal", "discount_pct", "status"], orders)),
      "incoming/invoices.csv": Buffer.from(serializeCsv(["invoice_id", "currency", "amount"], invoices)),
    },
    deliverables: ["out/net_paid.csv", "out/quarantine.csv", "out/segment_totals.csv", "out/reconciliation_summary.csv"],
    expectedContents: {
      "out/net_paid.csv": serializeCsv(["order_id", "customer_id", "segment", "net_usd"], netRows.map((r) => r.row)),
      "out/quarantine.csv": serializeCsv(["order_id", "customer_id", "reason", "subtotal"], qRows),
      "out/segment_totals.csv": segCsv,
      "out/reconciliation_summary.csv": reconCsv,
    },
  };
});

// 03: Timezone DST gap conversion + UTC hour windows.
export const spec03 = simpleSpec({
  id: "osws2-03-timezone-dst-windows",
  category: "temporal-normalization",
  difficulty: "L4",
  bucket: "boundary",
  tags: ["dst-gap-shift", "explicit-offset-table", "utc-window", "negative-cents", "24k-rows"],
  instructionBody: [
    "Convert local timestamps across two DST spring-forward transitions into UTC using ONLY the explicit offset table below (do NOT use OS timezone databases, because nonexistent-hour rules are defined explicitly here).",
    "Explicit rules:",
    "- Zone `America/New_York`: offset is UTC-05:00 (i.e. add 5 hours to local time to get UTC) for local timestamps `< 2026-03-08T02:00:00`, and UTC-04:00 (add 4 hours) for local timestamps `>= 2026-03-08T03:00:00`. Local timestamps in the nonexistent gap `[2026-03-08T02:00:00, 2026-03-08T03:00:00)` MUST be shifted forward by exactly 1 hour first (e.g. `02:15:00` becomes `03:15:00` local), then converted with offset UTC-04:00 (add 4 hours to `03:15:00` = `07:15:00Z`).",
    "- Zone `Europe/Berlin`: offset is UTC+01:00 (subtract 1 hour from local time to get UTC) for local timestamps `< 2026-03-29T02:00:00`, and UTC+02:00 (subtract 2 hours) for local timestamps `>= 2026-03-29T03:00:00`. Local timestamps in gap `[2026-03-29T02:00:00, 2026-03-29T03:00:00)` shift forward by exactly 1 hour first, then convert with UTC+02:00 (subtract 2 hours).",
    "- All local timestamps in `incoming/events.csv` are formatted `YYYY-MM-DDTHH:MM:SS` (zero-padded). Format `utc_iso` as `YYYY-MM-DDTHH:MM:SSZ` and `utc_hour_bucket` as `YYYY-MM-DDTHH:00Z` (UTC hour floor).",
    "Deliverables (4 CSVs):",
    "1. `out/utc_events.csv`: header `event_id,utc_iso,utc_hour_bucket` containing ALL 24,000 events sorted by `utc_iso` ascending, then `event_id` ascending.",
    "2. `out/window_summary.csv`: header `utc_date,event_count,net_amount_usd` for UTC calendar dates `2026-03-08` through `2026-03-29` inclusive (22 rows in chronological order), counting events in `utc_events.csv` whose `utc_iso` date part (`YYYY-MM-DD`) equals that date, with `net_amount_usd` = sum of those events' raw integer `amount_cents` divided by 100 formatted with exact 2 decimals (may be negative).",
    "3. `out/probe_hours.csv`: header `utc_hour_bucket,event_count,net_amount_usd` for the exact 24 UTC hour buckets listed in `config/probe_hours.txt` (one per line), in the EXACT order given in that file (compute `event_count` and `net_amount_usd` over all events with that `utc_hour_bucket`).",
    "4. `out/reconciliation_totals.csv`: header `metric,value` with exactly 3 rows in order: `total_events` (24000), `window_events_count` (sum of `event_count` in window_summary.csv), `gap_shifted_events_count` (number of input events in BOTH zones whose original local time fell inside their respective nonexistent 02:00-02:59 gap before shifting).",
  ].join("\n\n"),
}, () => {
  const rng = makeRng(20260303);
  const events = [];
  for (let i = 1; i <= 24000; i += 1) {
    const zone = i % 2 === 0 ? "America/New_York" : "Europe/Berlin";
    const day = zone === "America/New_York" ? rngInt(rng, 5, 11) : rngInt(rng, 26, 31);
    const hour = i % 19 === 0 ? 2 : rngInt(rng, 0, 23);
    events.push({
      event_id: `EV-${String(i).padStart(6, "0")}`,
      zone,
      local_ts: `2026-03-${String(day).padStart(2, "0")}T${String(hour).padStart(2, "0")}:${String(rngInt(rng, 0, 59)).padStart(2, "0")}:${String(rngInt(rng, 0, 59)).padStart(2, "0")}`,
      amount_cents: String(rngInt(rng, -50000, 500000)),
    });
  }
  function convert(e) {
    const localMs = Date.parse(`${e.local_ts}Z`);
    const gapStart = e.zone === "America/New_York" ? Date.UTC(2026, 2, 8, 2, 0, 0) : Date.UTC(2026, 2, 29, 2, 0, 0);
    const gapEnd = e.zone === "America/New_York" ? Date.UTC(2026, 2, 8, 3, 0, 0) : Date.UTC(2026, 2, 29, 3, 0, 0);
    const stdOffset = e.zone === "America/New_York" ? -5 * 3600 : 1 * 3600;
    const dstOffset = e.zone === "America/New_York" ? -4 * 3600 : 2 * 3600;
    let effLocal = localMs;
    let offset = localMs < gapStart ? stdOffset : dstOffset;
    const inGap = localMs >= gapStart && localMs < gapEnd;
    if (inGap) { effLocal = localMs + 3600_000; offset = dstOffset; }
    const epochSec = Math.floor((effLocal - offset * 1000) / 1000);
    const utcIso = new Date(epochSec * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
    return { e, utcIso, bucket: `${utcIso.slice(0, 13)}:00Z`, inGap };
  }
  const converted = events.map(convert);
  const allSorted = [...converted].sort((a, b) => compareCodeUnits(a.utcIso, b.utcIso) || compareCodeUnits(a.e.event_id, b.e.event_id));
  const days = [];
  for (let d = 8; d <= 29; d += 1) days.push(`2026-03-${String(d).padStart(2, "0")}`);
  const winRows = days.map((day) => {
    const sub = converted.filter((c) => c.utcIso.startsWith(day));
    return [day, String(sub.length), scaledToFixed(sumBig(sub, (c) => BigInt(c.e.amount_cents)), 2)];
  });
  const probeHours = allSorted.map((c) => c.bucket).filter((h, i, arr) => arr.indexOf(h) === i).filter((_, i) => i % 29 === 0).slice(0, 24);
  const probeRows = probeHours.map((h) => {
    const sub = converted.filter((c) => c.bucket === h);
    return [h, String(sub.length), scaledToFixed(sumBig(sub, (c) => BigInt(c.e.amount_cents)), 2)];
  });
  const reconRows = [
    ["total_events", String(events.length)],
    ["window_events_count", String(winRows.reduce((s, r) => s + Number(r[1]), 0))],
    ["gap_shifted_events_count", String(converted.filter((c) => c.inGap).length)],
  ];
  return {
    setupFiles: {
      "incoming/events.csv": Buffer.from(serializeCsv(["event_id", "zone", "local_ts", "amount_cents"], events)),
      "config/probe_hours.txt": Buffer.from(`${probeHours.join("\n")}\n`, "utf8"),
    },
    deliverables: ["out/utc_events.csv", "out/window_summary.csv", "out/probe_hours.csv", "out/reconciliation_totals.csv"],
    expectedContents: {
      "out/utc_events.csv": serializeCsv(["event_id", "utc_iso", "utc_hour_bucket"], allSorted.map((c) => [c.e.event_id, c.utcIso, c.bucket])),
      "out/window_summary.csv": serializeCsv(["utc_date", "event_count", "net_amount_usd"], winRows),
      "out/probe_hours.csv": serializeCsv(["utc_hour_bucket", "event_count", "net_amount_usd"], probeRows),
      "out/reconciliation_totals.csv": serializeCsv(["metric", "value"], reconRows),
    },
  };
});

// 04: Saga JSONL replay + byte-exact backup CSV manifest.
export const spec04 = simpleSpec({
  id: "osws2-04-saga-replay-ledger",
  category: "state-replay",
  difficulty: "L4",
  bucket: "positive",
  tags: ["jsonl", "saga-state-machine", "integer-seq", "sha256-manifest", "600-accounts"],
  instructionBody: [
    "Replay a distributed-saga JSONL event log across 30 shards and produce a byte-level integrity manifest plus reconciled balances and saga states.",
    "Inputs: `incoming/ledger/part_000.jsonl` .. `part_029.jsonl` (JSON lines `{seq,saga_id,type,from,to,amount_cents}` interleaved with malformed JSON lines and blank lines).",
    "Backup manifest rule: `out/backup_manifest.csv` has header `part_file,byte_size,sha256_hex` with 30 rows for `part_000.jsonl` .. `part_029.jsonl` in that numeric filename order (`part_file` is bare filename e.g. `part_000.jsonl`, `byte_size` is exact file byte count integer, `sha256_hex` is lowercase hex SHA-256 of exact raw file bytes).",
    "Replay rules (strict):",
    "- Concatenate valid records by parsing each line of every file (`part_000` first, then `part_001`, ...); skip blank/whitespace-only lines and lines that fail JSON parsing or lack numeric `seq`.",
    "- Deduplicate by `(saga_id, integer seq)` keeping the FIRST occurrence in concatenation order (`\"0042\"` and `\"42\"` are the same integer seq). Sort remaining events by integer `seq` ascending, then `saga_id` code-unit ascending.",
    "- Accounts `ACC-0001` .. `ACC-0600` start with balance `1000000` cents each. Saga initial state = `none`.",
    "- Transitions: `begin` in `none` -> `open` (no balance change). `debit` in `open` -> subtract `amount_cents` from `from` balance, state `debited`. `credit` in `debited` -> add `amount_cents` to `to` balance, state `credited`. `compensate` in `credited` -> add `amount_cents` to `from` AND subtract `amount_cents` from `to` (undo both legs), state `compensated`. `commit` in `credited` -> state `committed`; `commit` in `open` -> state `aborted`. `abort` in `open` -> state `aborted`; `abort_compensated` in `compensated` -> state `aborted_compensated`. Any event failing its state precondition is ignored.",
    "Deliverables (4 CSVs):",
    "1. `out/backup_manifest.csv` (as above).",
    "2. `out/account_balances.csv`: header `account_id,balance_usd` for all 600 accounts sorted by `account_id` ascending (`balance_usd` = balance cents / 100, 2 decimals).",
    "3. `out/saga_states.csv`: header `saga_id,final_state` for all 3,500 sagas `SAGA-00001`..`SAGA-03500` sorted by `saga_id` ascending.",
    "4. `out/conservation_check.csv`: header `metric,value` with exactly 3 rows in order: `total_balance_cents` (integer sum of all 600 final balances in cents — invariant must equal 600000000), `distinct_saga_states` (integer count of distinct `final_state` values appearing in saga_states.csv), `zero_sagas_without_final_state` (integer count of sagas in `none` state — should be 0).",
  ].join("\n\n"),
}, () => {
  const rng = makeRng(20260404);
  const accounts = Array.from({ length: 600 }, (_, i) => `ACC-${String(i + 1).padStart(4, "0")}`);
  const events = [];
  const sagaIds = [];
  let seq = 1;
  for (let s = 0; s < 3500; s += 1) {
    const sid = `SAGA-${String(s + 1).padStart(5, "0")}`;
    sagaIds.push(sid);
    const src = accounts[s % accounts.length];
    const dst = accounts[(s * 7 + 13) % accounts.length];
    const amt = String(rngInt(rng, 100, 50000));
    const roll = rng();
    const outcome = roll < 0.18 ? "abort" : roll < 0.32 ? "compensate" : "commit";
    const pushEv = (type) => { events.push({ seq: String(seq), saga_id: sid, type, from: src, to: dst, amount_cents: amt }); seq += 1; };
    pushEv("begin");
    if (outcome !== "abort") { pushEv("debit"); pushEv("credit"); }
    if (outcome === "compensate") pushEv("compensate");
    pushEv(outcome === "commit" ? "commit" : outcome === "compensate" ? "abort_compensated" : "abort");
  }
  const allEvents = [...events];
  for (let i = 0; i < 300; i += 1) allEvents.push({ ...events[rngInt(rng, 0, events.length - 1)] });
  const setupFiles = {};
  for (let shard = 0; shard < 30; shard += 1) {
    const lines = allEvents.filter((_, i) => i % 30 === shard).map((e) => JSON.stringify(e));
    lines.splice(3, 0, "{not valid json}", "   ", '{"broken":');
    setupFiles[`incoming/ledger/part_${String(shard).padStart(3, "0")}.jsonl`] = Buffer.from(`${lines.join("\n")}\n`, "utf8");
  }
  const manifestRows = [];
  for (let shard = 0; shard < 30; shard += 1) {
    const name = `part_${String(shard).padStart(3, "0")}.jsonl`;
    const buf = setupFiles[`incoming/ledger/${name}`];
    manifestRows.push([name, String(buf.length), sha256Hex(buf)]);
  }
  const seen = new Set();
  const ordered = [];
  for (const e of allEvents) {
    const key = `${e.saga_id}:${Number(e.seq)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    ordered.push(e);
  }
  ordered.sort((a, b) => Number(a.seq) - Number(b.seq) || compareCodeUnits(a.saga_id, b.saga_id));
  const bal = Object.fromEntries(accounts.map((a) => [a, 10000n * 100n]));
  const state = new Map();
  for (const e of ordered) {
    const st = state.get(e.saga_id) ?? "none";
    const amt = BigInt(e.amount_cents);
    if (e.type === "begin" && st === "none") state.set(e.saga_id, "open");
    else if (e.type === "debit" && st === "open") { bal[e.from] -= amt; state.set(e.saga_id, "debited"); }
    else if (e.type === "credit" && st === "debited") { bal[e.to] += amt; state.set(e.saga_id, "credited"); }
    else if (e.type === "compensate" && st === "credited") { bal[e.from] += amt; bal[e.to] -= amt; state.set(e.saga_id, "compensated"); }
    else if (e.type === "commit" && st === "credited") state.set(e.saga_id, "committed");
    else if (e.type === "commit" && st === "open") state.set(e.saga_id, "aborted");
    else if (e.type === "abort" && st === "open") state.set(e.saga_id, "aborted");
    else if (e.type === "abort_compensated" && st === "compensated") state.set(e.saga_id, "aborted_compensated");
  }
  const totalBal = sumBig(accounts.map((a) => bal[a]));
  const finalStates = sagaIds.map((sid) => state.get(sid) ?? "none");
  return {
    setupFiles,
    deliverables: ["out/backup_manifest.csv", "out/account_balances.csv", "out/saga_states.csv", "out/conservation_check.csv"],
    expectedContents: {
      "out/backup_manifest.csv": serializeCsv(["part_file", "byte_size", "sha256_hex"], manifestRows),
      "out/account_balances.csv": serializeCsv(["account_id", "balance_usd"], accounts.map((a) => [a, scaledToFixed(bal[a], 2)])),
      "out/saga_states.csv": serializeCsv(["saga_id", "final_state"], sagaIds.map((sid, i) => [sid, finalStates[i]])),
      "out/conservation_check.csv": serializeCsv(["metric", "value"], [
        ["total_balance_cents", String(totalBal)],
        ["distinct_saga_states", String(new Set(finalStates).size)],
        ["zero_sagas_without_final_state", String(finalStates.filter((s) => s === "none").length)],
      ]),
    },
  };
});

// 05: Progressive marginal brackets with return credits.
export const spec05 = simpleSpec({
  id: "osws2-05-progressive-tiers-credit",
  category: "pricing-finance",
  difficulty: "L4",
  bucket: "boundary",
  tags: ["progressive-brackets", "negative-credit-netting", "50-cent-floor", "band-crossfoot"],
  instructionBody: [
    "Compute progressive marginal-bracket invoices per SKU after netting return credits, with a minimum monthly floor and band cross-footing.",
    "Input: `incoming/usage.csv` (`usage_id,sku,units,unit_tag`, 28,000 rows; `units` may be negative representing returns). Sum `units` per SKU to get `net_units` (80 SKUs `SKU-001`..`SKU-080`).",
    "Pricing (exact integer math, never floats):",
    "- Bracket marginal widths: `T1` covers units 1..1000 at 0 bps; `T2` covers units 1001..10000 at 250 bps; `T3` covers units 10001..50000 at 400 bps; `T4` covers units above 50000 at 600 bps. One bps = 1/10000 of a cent per unit, so `band_cents = round_half_up(band_units * rate_bps / 10000)`. Round EACH band's cents separately half-up before summing.",
    "- If `net_units <= 0`: all 4 band charges are 0 and invoice is 0 cents (no floor for net_units <= 0).",
    "- Otherwise `invoice_cents` = sum of the 4 band cents, EXCEPT apply a 50-cent minimum monthly floor: if the sum of band cents is `< 50`, `invoice_cents` = 50 while the individual band charges remain unchanged.",
    "Deliverables (4 CSVs):",
    "1. `out/invoices.csv`: header `sku,net_units,invoice_usd`, 80 rows sorted by `sku` ascending, `invoice_usd` 2 decimals.",
    "2. `out/band_totals.csv`: header `band,total_usd`, exactly 4 rows in order `T1,T2,T3,T4` with sum of each band's cents across all SKUs (in USD, 2 decimals).",
    "3. `out/top_skus.csv`: header `sku,net_units,invoice_usd` for the 10 SKUs with the highest `invoice_usd` (break ties by `net_units` descending, then `sku` ascending), sorted in that rank order.",
    "4. `out/reconciliation.csv`: header `metric,value` with exactly 4 rows in order: `sum_of_band_usd` (sum of the 4 `total_usd` strings in band_totals.csv, 2 decimals), `total_invoice_usd` (sum of `invoice_usd` in invoices.csv, 2 decimals), `floor_adjustment_usd` (`total_invoice_usd - sum_of_band_usd`, 2 decimals), `non_positive_net_skus` (integer count of SKUs with net_units <= 0).",
  ].join("\n\n"),
}, () => {
  const rng = makeRng(20260505);
  const usage = [];
  for (let i = 0; i < 28000; i += 1) usage.push({ usage_id: `U-${String(i + 1).padStart(7, "0")}`, sku: `SKU-${String((i % 80) + 1).padStart(3, "0")}`, units: String(rngInt(rng, -200, 12000)), unit_tag: i % 11 === 0 ? "return" : "use" });
  const netMap = new Map();
  for (const u of usage) netMap.set(u.sku, (netMap.get(u.sku) ?? 0n) + BigInt(u.units));
  const bandsDef = [["T1", 0n, 1000n, 0], ["T2", 1000n, 10000n, 250], ["T3", 10000n, 50000n, 400], ["T4", 50000n, null, 600]];
  const priced = [...netMap.entries()].sort((a, b) => compareCodeUnits(a[0], b[0])).map(([sku, net]) => {
    const bands = { T1: 0n, T2: 0n, T3: 0n, T4: 0n };
    let sumB = 0n;
    if (net > 0n) {
      for (const [id, lo, hi, bps] of bandsDef) {
        const upper = hi === null || net < hi ? net : hi;
        if (upper > lo) {
          const c = divHalfUp((upper - lo) * BigInt(bps), 10000n);
          bands[id] = c;
          sumB += c;
        }
      }
    }
    const inv = sumB > 0n && sumB < 50n ? 50n : sumB;
    return { sku, net, bands, sumB, inv };
  });
  const bandCents = Object.fromEntries(bandsDef.map(([id]) => [id, sumBig(priced, (p) => p.bands[id])]));
  const totalInv = sumBig(priced, (p) => p.inv);
  const sumBandTotal = sumBig(bandsDef.map(([id]) => bandCents[id]));
  const top10 = [...priced].sort((a, b) => (a.inv !== b.inv ? (a.inv > b.inv ? -1 : 1) : a.net !== b.net ? (a.net > b.net ? -1 : 1) : compareCodeUnits(a.sku, b.sku))).slice(0, 10);
  return {
    setupFiles: { "incoming/usage.csv": Buffer.from(serializeCsv(["usage_id", "sku", "units", "unit_tag"], usage)) },
    deliverables: ["out/invoices.csv", "out/band_totals.csv", "out/top_skus.csv", "out/reconciliation.csv"],
    expectedContents: {
      "out/invoices.csv": serializeCsv(["sku", "net_units", "invoice_usd"], priced.map((p) => [p.sku, String(p.net), scaledToFixed(p.inv, 2)])),
      "out/band_totals.csv": serializeCsv(["band", "total_usd"], bandsDef.map(([id]) => [id, scaledToFixed(bandCents[id], 2)])),
      "out/top_skus.csv": serializeCsv(["sku", "net_units", "invoice_usd"], top10.map((p) => [p.sku, String(p.net), scaledToFixed(p.inv, 2)])),
      "out/reconciliation.csv": serializeCsv(["metric", "value"], [
        ["sum_of_band_usd", scaledToFixed(sumBandTotal, 2)],
        ["total_invoice_usd", scaledToFixed(totalInv, 2)],
        ["floor_adjustment_usd", scaledToFixed(totalInv - sumBandTotal, 2)],
        ["non_positive_net_skus", String(priced.filter((p) => p.net <= 0n).length)],
      ]),
    },
  };
});

// 06: 300 JSON batch files, NFC normalization, strict error precedence.
export const spec06 = simpleSpec({
  id: "osws2-06-schema-evolution-priority",
  category: "schema-migration",
  difficulty: "L4",
  bucket: "positive",
  tags: ["300-json-files", "nfc-unicode", "error-priority-order", "24k-records"],
  instructionBody: [
    "Migrate 24,000 heterogeneous records from 300 JSON batch files (`incoming/records/batch_000.json` .. `batch_299.json`, each a JSON array of objects) into a clean schema, enforcing a strict validation error priority.",
    "Allowed top-level keys by `v`: v1 = `id,v,full_name,mail,cents`; v2 = `id,v,name,email,amount_cents`; v3 = `id,v,profile,amountCents` (v3 `profile` is an object with `displayName` and `contact`).",
    "Validation runs in this EXACT priority order; a rejected record gets ONLY the FIRST failing code:",
    "1. `id_format`: `id` is not a string matching regex `^REC-[0-9]{6}$`.",
    "2. `missing_version`: `v` is missing, null, or not the integer 1, 2, or 3.",
    "3. `extra_field`: object has ANY top-level key outside its version's allowed set.",
    "4. `missing_contact`: email is missing, not a string, or empty after trim (v1 `mail`, v2 `email`, v3 `profile.contact`; if v3 `profile` is missing or not an object, contact is missing).",
    "5. `negative_amount`: amount is not a non-negative integer (`cents` for v1, `amount_cents` for v2, `amountCents` for v3).",
    "6. `name_too_short`: normalized name (Unicode NFC normalization, trim leading/trailing whitespace, collapse internal whitespace runs to one ASCII space) has fewer than 2 characters (`full_name`/`name`/`profile.displayName`; if missing/non-string use empty string).",
    "For migrated records, output fields `id` (string), `name` (normalized name), `email` (trimmed, lowercased email), `amount_cents` (integer).",
    "Deliverables (all 4 are .jsonl files with LF newline after EVERY object including the last — compact JSON with NO spaces between keys/colons, non-ASCII characters UNESCAPED i.e. raw UTF-8 characters like `json.dumps(obj, ensure_ascii=False, separators=(',', ':'))`, sorted by `id` ascending):",
    "1. `out/migrated_v1.jsonl`: migrated records originally of `v == 1`, exact key order `{\"id\":...,\"name\":...,\"email\":...,\"amount_cents\":...}`.",
    "2. `out/migrated_v2.jsonl`: migrated records originally of `v == 2` (same exact key order).",
    "3. `out/migrated_v3.jsonl`: migrated records originally of `v == 3` (same exact key order).",
    "4. `out/rejected.jsonl`: rejected records as compact JSON with exact key order `{\"id\":...,\"error_code\":...}` where `id` is raw `rec.id` converted to string (`\"\"` if missing/null; numbers -> decimal string without `.0`) and `error_code` is the first failing code above, sorted by `id` ascending (tie-break by `error_code` ascending).",
  ].join("\n\n"),
}, () => {
  const rng = makeRng(20260606);
  const records = [];
  for (let i = 0; i < 24000; i += 1) {
    const v = 1 + (i % 3);
    const rec = { id: `REC-${String(i + 1).padStart(6, "0")}`, v };
    if (v === 1) Object.assign(rec, { full_name: `  José   Muñoz ${i}  `, mail: i % 7 === 0 ? `User${i}@EXAMPLE.COM` : `u${i}@example.org`, cents: rngInt(rng, 0, 50000) });
    if (v === 2) Object.assign(rec, { name: `  Ana  Lü  ${i}`, email: `u${i}@example.org`, amount_cents: rngInt(rng, 0, 50000) });
    if (v === 3) Object.assign(rec, { profile: { displayName: `  Léa   Dû ${i}`, contact: `u${i}@example.org` }, amountCents: rngInt(rng, 0, 50000) });
    const trap = i % 41;
    if (trap === 0) rec.id = `BAD-${i}`;
    if (trap === 1) delete rec.v;
    if (trap === 2) { rec.id = "BAD-ID"; delete rec.v; }
    if (trap === 3) rec.unknown_extra = "x";
    if (trap === 4) { rec.unknown_extra = "x"; rec.id = `BAD-${i}`; } // id_format wins over extra_field
    if (trap === 5 && v === 3) { rec.profile = {}; rec.cents_neg_marker = true; delete rec.cents_neg_marker; }
    if (trap === 6) { if (v === 1) rec.cents = -10; if (v === 2) rec.amount_cents = -10; if (v === 3) rec.amountCents = -10; }
    records.push(rec);
  }
  const allowed = { 1: new Set(["id", "v", "full_name", "mail", "cents"]), 2: new Set(["id", "v", "name", "email", "amount_cents"]), 3: new Set(["id", "v", "profile", "amountCents"]) };
  function validate(rec) {
    if (typeof rec.id !== "string" || !/^REC-\d{6}$/.test(rec.id)) return { err: "id_format" };
    if (![1, 2, 3].includes(rec.v)) return { err: "missing_version" };
    if (Object.keys(rec).some((k) => !allowed[rec.v].has(k))) return { err: "extra_field" };
    const email = rec.v === 1 ? rec.mail : rec.v === 2 ? rec.email : (rec.profile && typeof rec.profile === "object" && !Array.isArray(rec.profile) ? rec.profile.contact : undefined);
    if (typeof email !== "string" || email.trim() === "") return { err: "missing_contact" };
    const amount = rec.v === 1 ? rec.cents : rec.v === 2 ? rec.amount_cents : rec.amountCents;
    if (typeof amount !== "number" || !Number.isInteger(amount) || amount < 0) return { err: "negative_amount" };
    const rawName = rec.v === 1 ? rec.full_name : rec.v === 2 ? rec.name : (rec.profile && typeof rec.profile === "object" && !Array.isArray(rec.profile) ? rec.profile.displayName : undefined);
    const name = String(typeof rawName === "string" ? rawName : "").normalize("NFC").trim().replace(/\s+/g, " ");
    if (name.length < 2) return { err: "name_too_short" };
    return { ok: { id: rec.id, name, email: email.trim().toLowerCase(), amount_cents: amount }, v: rec.v };
  }
  const byV = { 1: [], 2: [], 3: [] };
  const rejected = [];
  for (const rec of records) {
    const r = validate(rec);
    if (r.ok) byV[r.v].push(r.ok);
    else {
      const idStr = rec.id === undefined || rec.id === null ? "" : String(rec.id);
      rejected.push({ id: idStr, error_code: r.err });
    }
  }
  for (const v of [1, 2, 3]) byV[v].sort((a, b) => compareCodeUnits(a.id, b.id));
  rejected.sort((a, b) => compareCodeUnits(a.id, b.id) || compareCodeUnits(a.error_code, b.error_code));
  const toJsonl = (objs, keys) => objs.map((o) => JSON.stringify(Object.fromEntries(keys.map((k) => [k, o[k]])))).join("\n") + "\n";
  const setupFiles = {};
  for (let f = 0; f < 300; f += 1) {
    setupFiles[`incoming/records/batch_${String(f).padStart(3, "0")}.json`] = Buffer.from(JSON.stringify(records.slice(f * 80, (f + 1) * 80), null, 2), "utf8");
  }
  return {
    setupFiles,
    deliverables: ["out/migrated_v1.jsonl", "out/migrated_v2.jsonl", "out/migrated_v3.jsonl", "out/rejected.jsonl"],
    expectedContents: {
      "out/migrated_v1.jsonl": toJsonl(byV[1], ["id", "name", "email", "amount_cents"]),
      "out/migrated_v2.jsonl": toJsonl(byV[2], ["id", "name", "email", "amount_cents"]),
      "out/migrated_v3.jsonl": toJsonl(byV[3], ["id", "name", "email", "amount_cents"]),
      "out/rejected.jsonl": toJsonl(rejected, ["id", "error_code"]),
    },
  };
});

// 07: Mixed CSV dialects + European/US decimals + accounting parens.
export const spec07 = simpleSpec({
  id: "osws2-07-dialect-number-parsing",
  category: "data-ingestion",
  difficulty: "L4",
  bucket: "positive",
  tags: ["semicolon-pipe-tab", "decimal-comma", "accounting-parens", "30k-rows"],
  instructionBody: [
    "Ingest 40 delimited files in `incoming/feeds/` using three CSV dialects and normalize messy numeric strings into EUR cents.",
    "Dialects: `.csv` files are semicolon-delimited (`;`), `.psv` files are pipe-delimited (`|`), `.tsv` files are tab-delimited (`\\t`). All use standard RFC-4180 double-quote quoting (double-quoted fields, with escaped double quotes inside quoted fields). Header row in each file is `id,amount,currency,note` (separated by that file's delimiter).",
    "Amount parsing (exact decimal, then round half-up to integer native cents BEFORE currency conversion):",
    "- Trim whitespace and apply Unicode NFKC (fullwidth digits/parens -> ASCII).",
    "- Surrounding parentheses `(123.45)` mean negative. Leading `-` also means negative (if both appear, they cancel).",
    "- Separator disambiguation: if BOTH `.` and `,` appear, the RIGHTMOST is the decimal separator and the other is a thousands separator to strip. If ONLY `,` appears: treat `,` as a thousands separator ONLY if there is more than one comma, OR there is exactly one comma with exactly 3 digits after it AND 1 to 3 digits before it (e.g. `1,234` -> 1234); otherwise treat `,` as decimal separator (e.g. `1234,56` -> 1234.56, `45,6` -> 45.6). If ONLY `.` appears, treat `.` as decimal separator unless there are multiple `.` (then all but last are thousands separators).",
    "Currency conversion to EUR cents (integer math, half-up per row): multiply parsed native cents by `9200` and divide by `10000` (half-up) for `USD`; multiply by `1` for `EUR`; multiply by `11600` and divide by `10000` (half-up) for `GBP`.",
    "Deliverables (4 CSVs):",
    "1. `out/normalized_usd.csv`, 2. `out/normalized_eur.csv`, 3. `out/normalized_gbp.csv`: rows whose original `currency` is USD, EUR, GBP respectively, each with header `id,amount_native,amount_eur` (`amount_native` = parsed native cents/100 with 2 decimals including `-` for negative, `amount_eur` = converted EUR cents/100 with 2 decimals), sorted by `id` ascending.",
    "4. `out/currency_totals.csv`: header `currency,row_count,native_sum,eur_sum` with exactly 3 rows in order `USD,EUR,GBP`, where `native_sum` = sum of `amount_native` in that currency (native currency sum, NOT converted) and `eur_sum` = sum of `amount_eur` for that currency. All sums are sums of per-row integer cents then divided by 100 (2 decimals).",
  ].join("\n\n"),
}, () => {
  const rng = makeRng(20260707);
  const currencies = ["USD", "EUR", "GBP"];
  const rows = [];
  for (let i = 1; i <= 30000; i += 1) {
    const cur = currencies[i % 3];
    const intPart = rngInt(rng, 1, 99999);
    const decPart = String(rngInt(rng, 0, 99)).padStart(2, "0");
    const fmt = i % 4;
    let raw;
    if (fmt === 0) raw = `${intPart}.${decPart}`;
    else if (fmt === 1) raw = `${intPart.toLocaleString("en-US")}.${decPart}`;
    else if (fmt === 2) raw = intPart < 1000 ? `${intPart},${decPart}` : `${intPart.toLocaleString("de-DE")},${decPart}`;
    else raw = `(${intPart.toLocaleString("en-US")}.${decPart})`;
    if (fmt !== 3 && i % 17 === 0) raw = `-${raw}`;
    rows.push({ id: `TX-${String(i).padStart(7, "0")}`, cur, raw });
  }
  function parseAmt(raw0) {
    let s = raw0.trim().normalize("NFKC");
    let neg = false;
    if (s.startsWith("(") && s.endsWith(")")) { neg = true; s = s.slice(1, -1).trim(); }
    if (s.startsWith("-")) { neg = !neg; s = s.slice(1).trim(); }
    if (s.includes(",") && s.includes(".")) {
      if (s.lastIndexOf(",") > s.lastIndexOf(".")) s = s.replaceAll(".", "").replace(",", ".");
      else s = s.replaceAll(",", "");
    } else if (s.includes(",")) {
      const parts = s.split(",");
      const last = parts[parts.length - 1];
      if (parts.length > 2 || (last.length === 3 && /^\d{1,3}$/.test(parts[0]))) s = s.replaceAll(",", "");
      else s = s.replace(",", ".");
    } else if (s.includes(".")) {
      const parts = s.split(".");
      if (parts.length > 2) s = `${parts.slice(0, -1).join("")}.${parts[parts.length - 1]}`;
    }
    return decimalToScaled((neg ? "-" : "") + s, 2);
  }
  const setupFiles = {};
  for (let f = 0; f < 40; f += 1) {
    const chunk = rows.filter((_, i) => i % 40 === f);
    const fmt = f % 3;
    const delim = fmt === 0 ? ";" : fmt === 1 ? "|" : "\t";
    const ext = fmt === 0 ? "csv" : fmt === 1 ? "psv" : "tsv";
    const quote = (v) => (v.includes(delim) || v.includes('"') || v.includes("\n")) ? `"${v.replaceAll('"', '""')}"` : v;
    const lines = [[`id`, `amount`, `currency`, `note`].map(quote).join(delim)];
    for (const r of chunk) lines.push([r.id, r.raw, r.cur, `memo${delim === ";" && r.raw.includes(";") ? "" : ""}`].map(quote).join(delim));
    setupFiles[`incoming/feeds/feed_${String(f).padStart(2, "0")}.${ext}`] = Buffer.from(`${lines.join(f % 2 === 0 ? "\r\n" : "\n")}\n`, "utf8");
  }
  const enriched = rows.map((r) => {
    const nativeC = parseAmt(r.raw);
    const eurC = r.cur === "EUR" ? nativeC : divHalfUp(nativeC * BigInt(r.cur === "USD" ? 9200 : 11600), 10000n);
    return { id: r.id, cur: r.cur, nativeC, eurC, nativeStr: scaledToFixed(nativeC, 2), eurStr: scaledToFixed(eurC, 2) };
  }).sort((a, b) => compareCodeUnits(a.id, b.id));
  const perCurCsv = (cur) => serializeCsv(["id", "amount_native", "amount_eur"], enriched.filter((e) => e.cur === cur).map((e) => [e.id, e.nativeStr, e.eurStr]));
  const curTotals = serializeCsv(["currency", "row_count", "native_sum", "eur_sum"], currencies.map((cur) => {
    const sub = enriched.filter((e) => e.cur === cur);
    return [cur, String(sub.length), scaledToFixed(sumBig(sub, (e) => e.nativeC), 2), scaledToFixed(sumBig(sub, (e) => e.eurC), 2)];
  }));
  return {
    setupFiles,
    deliverables: ["out/normalized_usd.csv", "out/normalized_eur.csv", "out/normalized_gbp.csv", "out/currency_totals.csv"],
    expectedContents: {
      "out/normalized_usd.csv": perCurCsv("USD"),
      "out/normalized_eur.csv": perCurCsv("EUR"),
      "out/normalized_gbp.csv": perCurCsv("GBP"),
      "out/currency_totals.csv": curTotals,
    },
  };
});

// 08: FEFO lot expiry with priority ordering and conservation invariants.
export const spec08 = simpleSpec({
  id: "osws2-08-fefo-lot-expiry",
  category: "inventory-optimization",
  difficulty: "L5",
  bucket: "boundary",
  tags: ["fefo", "lot-expiry-cutoff", "priority-sort", "conservation-invariant"],
  instructionBody: [
    "Allocate warehouse demand against expiry-dated lots with FEFO (first-expired-first-out), strict expiry cutoffs, recall quarantine, and conservation invariants.",
    "Inputs: `incoming/lots.csv` (`lot_id,sku,qty,expiry_date,status`, 12,000 lots) and `incoming/demands.csv` (`order_line_id,sku,need_qty,order_date,priority`, 9,000 lines).",
    "Rules (exact order):",
    "- Process demand lines sorted by `order_date` ascending, then integer `priority` ascending (1 = highest), then `order_line_id` ascending.",
    "- For each line, eligible lots: same `sku`, `status == \"active\"`, remaining qty > 0, and `expiry_date > order_date` (STRICTLY greater — a lot expiring ON `order_date` is NOT eligible).",
    "- Allocate from eligible lots sorted by `expiry_date` ascending then `lot_id` ascending until demand is filled or stock runs out. Leftover lot quantities carry over to later demand lines. `status == \"recall\"` lots are NEVER allocated: their `remaining_qty` stays equal to their original `qty`.",
    "Deliverables (4 CSVs):",
    "1. `out/lots_remaining.csv`: header `lot_id,sku,expiry_date,remaining_qty` for ALL 12,000 lots sorted by `lot_id` ascending (integers as decimal strings, including 0).",
    "2. `out/backorders.csv`: header `order_line_id,sku,order_date,unfilled_qty` for demand lines with `unfilled_qty = need_qty - shipped_for_line > 0` sorted by `order_line_id` ascending.",
    "3. `out/sku_backorder_totals.csv`: header `sku,backorder_lines,unfilled_units` — ONLY for SKUs that appear in `backorders.csv` with `unfilled_units > 0`, sorted by `unfilled_units` (integer) DESCENDING, tie-break `sku` ascending.",
    "4. `out/inventory_reconciliation.csv`: header `metric,value` with exactly 5 rows in order: `starting_total_units` (sum of original qty across all 12,000 lots), `shipped_units` (sum of allocated units across all demand lines), `recall_lot_remaining_units` (sum of `remaining_qty` for `status==\"recall\"` lots), `total_remaining_units` (sum of `remaining_qty` column in lots_remaining.csv), `conservation_residual` (integer `starting_total_units - shipped_units - total_remaining_units`, must be 0).",
  ].join("\n\n"),
}, () => {
  const rng = makeRng(20260808);
  const lots = [];
  for (let i = 1; i <= 12000; i += 1) {
    const sku = `ITEM-${String((i % 200) + 1).padStart(3, "0")}`;
    const expDay = rngInt(rng, 10, 60);
    const expDate = expDay <= 31 ? `2026-04-${String(expDay).padStart(2, "0")}` : `2026-05-${String(expDay - 31).padStart(2, "0")}`;
    lots.push({ lot_id: `LOT-${String(i).padStart(6, "0")}`, sku, qty: BigInt(rngInt(rng, 1, 40)), expiry_date: expDate, status: i % 53 === 0 ? "recall" : "active", remaining: 0n });
  }
  for (const l of lots) l.remaining = l.qty;
  const demands = [];
  for (let i = 1; i <= 9000; i += 1) demands.push({ order_line_id: `DL-${String(i).padStart(6, "0")}`, sku: `ITEM-${String(rngInt(rng, 1, 200)).padStart(3, "0")}`, need_qty: BigInt(rngInt(rng, 5, 200)), order_date: `2026-04-${String(rngInt(rng, 1, 28)).padStart(2, "0")}`, priority: rngInt(rng, 1, 5) });
  const sortedD = [...demands].sort((a, b) => compareCodeUnits(a.order_date, b.order_date) || a.priority - b.priority || compareCodeUnits(a.order_line_id, b.order_line_id));
  const lotsBySku = new Map();
  for (const l of lots) {
    if (!lotsBySku.has(l.sku)) lotsBySku.set(l.sku, []);
    lotsBySku.get(l.sku).push(l);
  }
  const backorders = [];
  let shippedTotal = 0n;
  for (const d of sortedD) {
    let need = d.need_qty;
    const cands = (lotsBySku.get(d.sku) ?? []).filter((l) => l.status === "active" && l.expiry_date > d.order_date && l.remaining > 0n);
    cands.sort((a, b) => compareCodeUnits(a.expiry_date, b.expiry_date) || compareCodeUnits(a.lot_id, b.lot_id));
    for (const c of cands) {
      if (need <= 0n) break;
      const take = c.remaining < need ? c.remaining : need;
      c.remaining -= take;
      need -= take;
    }
    const shipped = d.need_qty - need;
    shippedTotal += shipped;
    if (need > 0n) backorders.push({ line: [d.order_line_id, d.sku, d.order_date, String(need)], sku: d.sku, unfilled: need });
  }
  backorders.sort((a, b) => compareCodeUnits(a.line[0], b.line[0]));
  const skuBo = new Map();
  for (const b of backorders) skuBo.set(b.sku, { lines: (skuBo.get(b.sku)?.lines ?? 0) + 1, units: (skuBo.get(b.sku)?.units ?? 0n) + b.unfilled });
  const skuBoRows = [...skuBo.entries()].filter(([, v]) => v.units > 0n).sort((a, b) => (a[1].units !== b[1].units ? (a[1].units > b[1].units ? -1 : 1) : compareCodeUnits(a[0], b[0]))).map(([sku, v]) => [sku, String(v.lines), String(v.units)]);
  const remLots = [...lots].sort((a, b) => compareCodeUnits(a.lot_id, b.lot_id));
  const startTotal = sumBig(lots, (l) => l.qty);
  const remTotal = sumBig(lots, (l) => l.remaining);
  const recallRem = sumBig(lots.filter((l) => l.status === "recall"), (l) => l.remaining);
  return {
    setupFiles: {
      "incoming/lots.csv": Buffer.from(serializeCsv(["lot_id", "sku", "qty", "expiry_date", "status"], lots.map((l) => [l.lot_id, l.sku, String(l.qty), l.expiry_date, l.status]))),
      "incoming/demands.csv": Buffer.from(serializeCsv(["order_line_id", "sku", "need_qty", "order_date", "priority"], demands.map((d) => [d.order_line_id, d.sku, String(d.need_qty), d.order_date, String(d.priority)]))),
    },
    deliverables: ["out/lots_remaining.csv", "out/backorders.csv", "out/sku_backorder_totals.csv", "out/inventory_reconciliation.csv"],
    expectedContents: {
      "out/lots_remaining.csv": serializeCsv(["lot_id", "sku", "expiry_date", "remaining_qty"], remLots.map((l) => [l.lot_id, l.sku, l.expiry_date, String(l.remaining)])),
      "out/backorders.csv": serializeCsv(["order_line_id", "sku", "order_date", "unfilled_qty"], backorders.map((b) => b.line)),
      "out/sku_backorder_totals.csv": serializeCsv(["sku", "backorder_lines", "unfilled_units"], skuBoRows),
      "out/inventory_reconciliation.csv": serializeCsv(["metric", "value"], [
        ["starting_total_units", String(startTotal)],
        ["shipped_units", String(shippedTotal)],
        ["recall_lot_remaining_units", String(recallRem)],
        ["total_remaining_units", String(remTotal)],
        ["conservation_residual", String(startTotal - shippedTotal - remTotal)],
      ]),
    },
  };
});

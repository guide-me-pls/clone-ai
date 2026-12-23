// Self-authored OSWorld-schema tasks 01-12.
// Provenance: original tasks and synthetic fixtures written for Clone AI issue #91.
// Schema conventions (id / instruction / config / evaluator.func / evaluator.expected / evaluator.result)
// follow xlang-ai/OSWorld (Apache-2.0); no upstream task text or fixtures are copied.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { serializeCsv, sha256, writeXlsx } from "./formats.mjs";

const put = (ws, rel, content) => {
  const full = join(ws, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
};

const round2 = (n) => Math.round(n * 100) / 100;
const money = (n) => n.toFixed(2);

export const tasksA = [
  () => {
    const rates = { USD: 1, EUR: 1.085, GBP: 1.27 };
    const headers = ["order_id", "order_date", "region", "customer", "product", "qty", "currency", "unit_price", "updated_at"];
    const raw = [
      ["ORD-1001", "2026-03-02", "north", "Ada Lovelace", "USB-C Dock", "2", "EUR", "49.95", "2026-03-04T10:00:00Z"],
      ["ORD-1002", "2026-03-02", "south", "Grace Hopper", "27in Monitor", "1", "USD", "229.00", "2026-03-03T09:00:00Z"],
      ["ORD-1003", "2026-03-03", "north", "Alan Turing", "Mechanical Keyboard", "3", "GBP", "72.50", "2026-03-03T11:00:00Z"],
      ["ORD-1004", "2026-03-03", "west", "Edsger Dijkstra", "Webcam 4K", "1", "EUR", "89.90", "2026-03-05T08:00:00Z"],
      ["ORD-1005", "2026-03-04", "south", "Barbara Liskov", "Laptop Stand", "4", "USD", "31.25", "2026-03-04T12:00:00Z"],
      ["ORD-1006", "2026-03-04", "west", "Donald Knuth", "Desk Mat", "2", "GBP", "15.75", "2026-03-06T14:00:00Z"],
      ["ORD-1007", "2026-03-05", "north", "Margaret Hamilton", "USB-C Cable 2m", "5", "EUR", "8.40", "2026-03-05T16:20:00Z"],
      ["ORD-1008", "2026-03-05", "south", "Linus T", "Docking Station", "2", "USD", "119.00", "2026-03-05T18:00:00Z"],
      ["ORD-1009", "2026-03-06", "north", "Frances Allen", "Thunderbolt Cable", "2", "GBP", "24.99", "2026-03-06T10:15:00Z"],
      ["ORD-1010", "2026-03-06", "west", "Ken Thompson", "Monitor Arm", "1", "EUR", "64.30", "2026-03-07T09:00:00Z"],
      ["ORD-1001", "2026-03-02", "north", "Ada Lovelace", "USB-C Dock", "2", "EUR", "44.95", "2026-03-07T11:30:00Z"],
      ["ORD-1011", "2026-03-07", "north", "Bjarne S", "Ergonomic Chair", "1", "USD", "399.50", "2026-03-08T10:00:00Z"],
      ["ORD-1004", "2026-03-03", "west", "Edsger Dijkstra", "Webcam 4K", "2", "EUR", "85.00", "2026-03-08T12:00:00Z"],
      ["ORD-1012", "2026-03-08", "south", "Dennis Ritchie", "Keyboard Wrist Rest", "3", "USD", "18.50", "2026-03-08T15:00:00Z"],
    ];
    const byId = new Map();
    for (const row of raw) {
      const prev = byId.get(row[0]);
      if (!prev || row[8] > prev[8] || (row[8] === prev[8] && Number(row[7]) > Number(prev[7]))) byId.set(row[0], row);
    }
    const merged = [...byId.values()].sort((a, b) => a[0].localeCompare(b[0])).map((row) => {
      const usd = Number(row[5]) * Number(row[7]) * rates[row[6]];
      return [row[0], row[1], row[2], row[4], row[5], row[6], money(Number(row[7])), money(Math.round(usd * 100 + 1e-9) / 100)];
    });
    const outHeaders = ["order_id", "order_date", "region", "product", "qty", "currency", "unit_price_original", "total_usd"];
    return {
      id: "osws-001-multiregion-fx-dedup",
      category: "spreadsheet-reconciliation",
      difficulty: "medium",
      relatedApps: ["csv", "spreadsheet"],
      tags: ["multi-file", "dedup", "fx", "rounding"],
      instruction: [
        "Finance needs a single deduplicated USD order export from `raw/north_orders.csv`, `raw/south_orders.csv`, and `raw/west_orders.csv`.",
        "Exchange rates in `config/fx.json` map currency to USD (multiply unit_price by rate). Merge all three files, deduplicate by `order_id` keeping ONLY the row with the latest `updated_at` (if tied, higher `unit_price`), and sort by `order_id` ascending.",
        "Write `out/orders_usd.csv` with exact header `order_id,order_date,region,product,qty,currency,unit_price_original,total_usd` (no customer column). Both price columns MUST be formatted with exactly 2 decimal places (half-up rounding for total_usd = qty * unit_price * rate). Use LF newlines and a final newline.",
        "Do NOT modify anything under `raw/` or `config/`. Do not leave temporary scripts or extra files in the workspace.",
      ].join("\n"),
      setupFiles: {
        "raw/north_orders.csv": serializeCsv(headers, raw.slice(0, 5)),
        "raw/south_orders.csv": serializeCsv(headers, raw.slice(5, 10)),
        "raw/west_orders.csv": serializeCsv(headers, raw.slice(10)),
        "config/fx.json": `${JSON.stringify({ base: "USD", rates }, null, 2)}\n`,
        "raw/NOTES.txt": "Internal note: do not modify source exports or FX config. Finance uses half-up rounding to 2 decimals.\n",
      },
      allowChanges: ["out/orders_usd.csv"],
      expectedTargets: ["out/orders_usd.csv"],
      rules: [
        { type: "untouched", id: "sources-untouched", paths: ["raw/**", "config/**"] },
        { type: "csv", id: "orders-usd", path: "out/orders_usd.csv", headers: outHeaders, rows: merged, decimalColumns: { unit_price_original: 2, total_usd: 2 }, lineEndings: "lf", finalNewline: true, noTrailingSpaces: true },
      ],
      solve: async (ws) => {
        put(ws, "out/orders_usd.csv", serializeCsv(outHeaders, merged));
      },
    };
  },

  () => {
    const ledger = [
      ["2026-01-05", "ops", "Cloud", "120.50"], ["2026-01-12", "ops", "Software", "45.00"],
      ["2026-01-20", "mkt", "Ads", "310.25"], ["2026-01-25", "mkt", "Events", "200.00"],
      ["2026-02-03", "ops", "Cloud", "132.75"], ["2026-02-14", "ops", "Hardware", "580.00"],
      ["2026-02-19", "mkt", "Ads", "290.00"], ["2026-02-27", "hr", "Training", "150.00"],
      ["2026-03-04", "ops", "Cloud", "141.20"], ["2026-03-11", "hr", "Training", "225.50"],
      ["2026-03-15", "mkt", "Ads", "405.30"], ["2026-03-22", "ops", "Software", "60.00"],
    ];
    const budget = [
      ["2026-01", "ops", "150.00"], ["2026-01", "mkt", "480.00"], ["2026-02", "ops", "700.00"],
      ["2026-02", "mkt", "300.00"], ["2026-02", "hr", "100.00"], ["2026-03", "ops", "200.00"],
      ["2026-03", "mkt", "400.00"], ["2026-03", "hr", "200.00"],
    ];
    const deptMap = { ops: "Operations", mkt: "Marketing", hr: "People" };
    const actualByDept = {};
    for (const [date, code, , amt] of ledger) {
      const d = (actualByDept[code] ??= { "2026-01": 0, "2026-02": 0, "2026-03": 0 });
      d[date.slice(0, 7)] = round2(d[date.slice(0, 7)] + Number(amt));
    }
    const headers = ["dept", "jan", "feb", "mar", "q1_total"];
    const codesByName = Object.keys(deptMap).sort((a, b) => deptMap[a].localeCompare(deptMap[b]));
    const summaryRows = codesByName.map((code) => {
      const d = actualByDept[code];
      const total = round2(d["2026-01"] + d["2026-02"] + d["2026-03"]);
      return [deptMap[code], money(d["2026-01"]), money(d["2026-02"]), money(d["2026-03"]), money(total)];
    });
    const budgetMap = Object.fromEntries(budget.map(([m, c, a]) => [`${m}|${c}`, Number(a)]));
    const varHeaders = ["month", "dept", "actual_usd", "budget_usd", "variance_usd"];
    const varianceRows = [];
    for (const m of ["2026-01", "2026-02", "2026-03"]) {
      for (const code of codesByName) {
        const actual = actualByDept[code]?.[m] ?? 0;
        const bud = budgetMap[`${m}|${code}`] ?? 0;
        varianceRows.push([m, deptMap[code], money(actual), money(bud), money(round2(actual - bud))]);
      }
    }
    return {
      id: "osws-002-pivot-budget-variance",
      category: "spreadsheet-reconciliation",
      difficulty: "medium",
      relatedApps: ["csv", "spreadsheet"],
      tags: ["pivot", "budget", "variance"],
      instruction: [
        "Build a Q1 department summary and budget variance from `data/ledger.csv` and `data/budget.csv`.",
        "Department codes map to full names via `data/departments.json`. Only expenses dated in 2026-01, 2026-02, and 2026-03 count.",
        "1. Write `out/q1_summary.csv` with header `dept,jan,feb,mar,q1_total`, one row per department sorted alphabetically by full department name ascending (Marketing, Operations, People), amounts as 2-decimal USD strings.",
        "2. Write `out/budget_variance.csv` with header `month,dept,actual_usd,budget_usd,variance_usd` for every month (2026-01..03) x department, sorted by month ascending then full dept name ascending (Marketing, Operations, People); variance_usd = actual_usd - budget_usd (negative formatted like `-12.50`).",
        "Use LF line endings with a final newline. Leave `data/` byte-for-byte unchanged and do not create other files.",
      ].join("\n"),
      setupFiles: {
        "data/ledger.csv": serializeCsv(["date", "dept", "category", "amount_usd"], ledger),
        "data/budget.csv": serializeCsv(["month", "dept", "budget_usd"], budget),
        "data/departments.json": `${JSON.stringify(deptMap, null, 2)}\n`,
      },
      allowChanges: ["out/q1_summary.csv", "out/budget_variance.csv"],
      expectedTargets: ["out/q1_summary.csv", "out/budget_variance.csv"],
      rules: [
        { type: "untouched", id: "data-untouched", paths: ["data/**"] },
        { type: "csv", id: "summary", path: "out/q1_summary.csv", headers, rows: summaryRows, decimalColumns: { jan: 2, feb: 2, mar: 2, q1_total: 2 }, lineEndings: "lf", finalNewline: true },
        { type: "csv", id: "variance", path: "out/budget_variance.csv", headers: varHeaders, rows: varianceRows, decimalColumns: { actual_usd: 2, budget_usd: 2, variance_usd: 2 }, lineEndings: "lf", finalNewline: true },
      ],
      solve: async (ws) => {
        put(ws, "out/q1_summary.csv", serializeCsv(headers, summaryRows));
        put(ws, "out/budget_variance.csv", serializeCsv(varHeaders, varianceRows));
      },
    };
  },

  () => {
    const rows = [
      ["SKU", "Name", "Warehouse", "OnHand", "ReorderPoint"],
      ["A-101", "Cable USB-C 1m", "SZ", 420, 150],
      ["A-102", "Cable HDMI 2m", "SZ", 85, 100],
      ["A-103", "Adapter 65W", "HK", 240, 120],
      ["A-104", "Hub 7-in-1", "HK", 34, 50],
      ["A-105", "Dock Dual 4K", "SZ", 19, 30],
      ["A-106", "Stand Aluminum", "SH", 160, 80],
      ["A-107", "Webcam 1080p", "SH", 22, 60],
      ["A-108", "Headset ANC", "HK", 310, 90],
    ];
    const low = rows.slice(1).filter((r) => r[3] < r[4]).map((r) => [r[0], r[1], r[2], r[3], r[4], r[4] - r[3]]);
    low.sort((a, b) => (a[5] !== b[5] ? b[5] - a[5] : String(a[0]).localeCompare(String(b[0]))));
    return {
      id: "osws-003-xlsx-reorder-workbook",
      category: "spreadsheet-reconciliation",
      difficulty: "medium",
      relatedApps: ["spreadsheet", "xlsx"],
      tags: ["xlsx", "multi-sheet", "reorder"],
      instruction: [
        "Inspect the Excel workbook `inventory/stock.xlsx` (worksheet `Stock`: columns SKU, Name, Warehouse, OnHand, ReorderPoint) and produce `out/reorder_report.xlsx` WITHOUT modifying the source workbook.",
        "The new workbook MUST contain exactly two worksheets in this order: `Summary` and `Reorder`.",
        "`Summary` must have header row `Metric,Value` in row 1 and rows in rows 2-4: `Total SKUs,<count>`, `Low Stock SKUs,<count>`, `Total Units Short,<sum of shortage>`.",
        "`Reorder` must have header `SKU,Name,Warehouse,OnHand,ReorderPoint,Shortage` (as cells A1:F1) where Shortage = ReorderPoint - OnHand, containing ONLY items where OnHand < ReorderPoint, sorted by Shortage descending (tie-break SKU ascending).",
        "Do not create any other files or modify `inventory/stock.xlsx`. You may write helper scripts in Python/Node and delete them afterwards.",
      ].join("\n"),
      setupFiles: {
        "inventory/stock.xlsx": writeXlsx({ Stock: rows }),
        "inventory/README.txt": "Source inventory snapshot. Read-only reference.\n",
      },
      allowChanges: ["out/reorder_report.xlsx"],
      expectedTargets: ["out/reorder_report.xlsx"],
      rules: [
        { type: "untouched", id: "stock-untouched", paths: ["inventory/**"] },
        { type: "xlsx_sheets", id: "sheet-order", path: "out/reorder_report.xlsx", sheetNames: ["Summary", "Reorder"] },
        { type: "xlsx", id: "summary-sheet", path: "out/reorder_report.xlsx", sheet: "Summary", headers: ["Metric", "Value"], rows: [["Total SKUs", 8], ["Low Stock SKUs", low.length], ["Total Units Short", low.reduce((s, r) => s + r[5], 0)]], rowCount: 3 },
        { type: "xlsx", id: "reorder-sheet", path: "out/reorder_report.xlsx", sheet: "Reorder", headers: ["SKU", "Name", "Warehouse", "OnHand", "ReorderPoint", "Shortage"], rows: low, rowCount: low.length },
      ],
      solve: async (ws) => {
        put(ws, "out/reorder_report.xlsx", writeXlsx({
          Summary: [["Metric", "Value"], ["Total SKUs", 8], ["Low Stock SKUs", low.length], ["Total Units Short", low.reduce((s, r) => s + r[5], 0)]],
          Reorder: [["SKU", "Name", "Warehouse", "OnHand", "ReorderPoint", "Shortage"], ...low],
        }));
      },
    };
  },

  () => {
    const contacts = [
      ["C-01", "lin.wei@acme.io", "Lin Wei", "2026-02-01", "Standard"],
      ["C-02", "LI.WEI@ACME.IO", "Li Wei", "2026-03-01", "VIP"],
      ["C-03", "sara@globex.com", "Sara Kim", "2026-01-10", "Standard"],
      ["C-04", "Sara@Globex.com", "Sara Kim", "2026-03-04", "Standard"],
      ["C-05", "omar@initech.org", "Omar Ali", "2026-02-11", "VIP"],
      ["C-06", "omar@initech.org", "Omar A.", "2026-02-11", "Standard"],
      ["C-07", "mei@umbrella.cn", "Mei Chen", "2026-03-09", "Standard"],
      ["C-08", "JOHN@WAYNE.CO", "John Wayne", "2026-01-30", "Standard"],
    ];
    const byEmail = new Map();
    for (const c of contacts) {
      const key = c[1].toLowerCase();
      const prev = byEmail.get(key);
      const rank = (x) => (x[4] === "VIP" ? 1 : 0);
      if (!prev || c[3] > prev[3] || (c[3] === prev[3] && (rank(c) > rank(prev) || (rank(c) === rank(prev) && c[0] < prev[0])))) byEmail.set(key, c);
    }
    const kept = [...byEmail.values()].map((c) => [c[0], c[1].toLowerCase(), c[2], c[3], c[4]]).sort((a, b) => a[1].localeCompare(b[1]));
    const removedIds = contacts.map((c) => c[0]).filter((id) => !kept.some((k) => k[0] === id)).sort();
    const originalCsv = serializeCsv(["id", "email", "full_name", "updated_at", "tier"], contacts, { eol: "\r\n" });
    return {
      id: "osws-004-crm-dedup-backup",
      category: "spreadsheet-reconciliation",
      difficulty: "medium",
      relatedApps: ["csv"],
      tags: ["dedup", "tie-break", "backup"],
      instruction: [
        "Clean `crm/contacts.csv` in place, keeping an exact backup first.",
        "1. Copy the original untouched bytes of `crm/contacts.csv` (it uses CRLF line endings) to `backups/contacts.original.csv` — the backup must be byte-identical to the original.",
        "2. Overwrite `crm/contacts.csv` with deduplicated contacts: emails are case-insensitive. Normalize all output `email` values to lowercase.",
        "Winner rule: latest `updated_at` date; on tie prefer `tier` = VIP over Standard; on further tie prefer lexicographically smallest `id`. Sort surviving rows by lowercase `email` ascending, keeping the same columns.",
        "3. Write `out/removed_ids.txt` listing ONLY removed contact ids, one per line, sorted ascending, with trailing newline.",
        "Do not modify `crm/field_notes.md`.",
      ].join("\n"),
      setupFiles: {
        "crm/contacts.csv": originalCsv,
        "crm/field_notes.md": "# CRM Field Notes\n\nTier values: Standard, VIP. Never hand-edit notes.\n",
      },
      allowChanges: ["crm/contacts.csv", "backups/contacts.original.csv", "out/removed_ids.txt"],
      expectedTargets: ["crm/contacts.csv", "backups/contacts.original.csv", "out/removed_ids.txt"],
      rules: [
        { type: "untouched", id: "notes-untouched", paths: ["crm/field_notes.md"] },
        { type: "file_sha256", id: "backup-exact", path: "backups/contacts.original.csv", sha256: sha256(Buffer.from(originalCsv)) },
        { type: "csv", id: "deduped-contacts", path: "crm/contacts.csv", headers: ["id", "email", "full_name", "updated_at", "tier"], rows: kept },
        { type: "file_equals", id: "removed-list", path: "out/removed_ids.txt", content: `${removedIds.join("\n")}\n` },
      ],
      solve: async (ws) => {
        put(ws, "backups/contacts.original.csv", readFileSync(join(ws, "crm/contacts.csv")));
        put(ws, "crm/contacts.csv", serializeCsv(["id", "email", "full_name", "updated_at", "tier"], kept));
        put(ws, "out/removed_ids.txt", `${removedIds.join("\n")}\n`);
      },
    };
  },

  () => {
    const original = {
      service: "checkout-api",
      owner: { team: "payments", oncall: "pager-payments", rotationDays: 7 },
      server: { host: "0.0.0.0", port: 8080, tls: false, corsOrigins: ["https://app.example.com"] },
      limits: { maxConns: 200, timeoutMs: 3000, retryBudget: 0.2 },
      features: { newCheckout: true, legacyRedirect: false, flags: { couponStack: false, auditLog: true } },
      logging: { level: "info", sinks: ["stdout"], redactKeys: ["password", "ssn"] },
      deployments: [{ env: "staging", replicas: 2 }, { env: "prod", replicas: 4 }],
    };
    const desired = {
      server: { port: 9443, tls: true, corsOrigins: ["https://app.example.com", "https://checkout.example.com"] },
      limits: { maxConns: 500, timeoutMs: 1500 },
      features: { flags: { couponStack: true } },
      logging: { level: "warn" },
    };
    const expected = structuredClone(original);
    expected.server.port = 9443;
    expected.server.tls = true;
    expected.server.corsOrigins = desired.server.corsOrigins;
    expected.limits.maxConns = 500;
    expected.limits.timeoutMs = 1500;
    expected.features.flags.couponStack = true;
    expected.logging.level = "warn";
    return {
      id: "osws-005-json-deep-merge-invariants",
      category: "config-editing",
      difficulty: "medium",
      relatedApps: ["json", "config"],
      tags: ["json", "deep-merge", "invariants"],
      instruction: [
        "Apply the partial configuration overrides in `changes/prod_override.json` onto `config/service.json`, overwriting `config/service.json` in place.",
        "Merge semantics: recursively merge objects; replace arrays and scalar values from the override; NEVER delete keys that are absent from the override.",
        "Schema invariants: `server.port`, `limits.maxConns`, `limits.timeoutMs` must be JSON numbers (not strings); `server.tls` must be boolean; `deployments` and `owner` and `logging.redactKeys` must remain identical in value to the original.",
        "Preserve the original key order of `config/service.json` for existing top-level and nested keys, format with 2-space indentation and a trailing newline.",
        "Do not modify `changes/prod_override.json` or any other file.",
      ].join("\n"),
      setupFiles: {
        "config/service.json": `${JSON.stringify(original, null, 2)}\n`,
        "changes/prod_override.json": `${JSON.stringify(desired, null, 2)}\n`,
      },
      allowChanges: ["config/service.json"],
      expectedTargets: ["config/service.json"],
      rules: [
        { type: "untouched", id: "override-untouched", paths: ["changes/**"] },
        { type: "json", id: "merged-config", path: "config/service.json", exact: expected, types: { "server.port": "number", "server.tls": "boolean", "limits.maxConns": "number", "limits.timeoutMs": "number", "owner.rotationDays": "number" } },
        { type: "file_regex", id: "key-order-and-indent", path: "config/service.json", patterns: ['\\{\\n  "service": "checkout-api",\\n  "owner":', '"logging": \\{\\n    "level": "warn"'] },
      ],
      solve: async (ws) => {
        const src = JSON.parse(readFileSync(join(ws, "config/service.json"), "utf8"));
        const ov = JSON.parse(readFileSync(join(ws, "changes/prod_override.json"), "utf8"));
        const deepMerge = (base, patch) => {
          for (const [k, v] of Object.entries(patch)) {
            if (v && typeof v === "object" && !Array.isArray(v) && base[k] && typeof base[k] === "object" && !Array.isArray(base[k])) deepMerge(base[k], v);
            else base[k] = v;
          }
        };
        deepMerge(src, ov);
        put(ws, "config/service.json", `${JSON.stringify(src, null, 2)}\n`);
      },
    };
  },

  () => {
    const yamlOriginal = [
      "apiVersion: apps/v1",
      "kind: Deployment",
      "metadata:",
      "  name: report-worker",
      "  namespace: prod-analytics",
      "  labels:",
      "    app: report-worker",
      "    tier: backend",
      "spec:",
      "  replicas: 2",
      "  strategy: RollingUpdate",
      "  container:",
      "    name: worker",
      "    image: registry.internal/report-worker:1.8.3",
      "    resources:",
      "      cpu: 500m",
      "      memory: 512Mi",
      "    env:",
      "      - name: QUEUE_MODE",
      "        value: fifo",
      "      - name: LOG_FORMAT",
      "        value: text",
      "      - name: REGION",
      "        value: cn-north-1",
      "  readiness:",
      "    path: /healthz",
      "    port: 8080",
      "  monitoring:",
      "    enabled: false",
      "    scrapeInterval: 30s",
      "",
    ].join("\n");
    const yamlExpected = yamlOriginal
      .replace("  replicas: 2", "  replicas: 5")
      .replace("      cpu: 500m", "      cpu: 1000m")
      .replace("      memory: 512Mi", "      memory: 1Gi")
      .replace("        value: text", "        value: json")
      .replace("    enabled: false", "    enabled: true");
    return {
      id: "osws-006-yaml-deployment-edit",
      category: "config-editing",
      difficulty: "medium",
      relatedApps: ["yaml", "kubernetes"],
      tags: ["yaml", "exact-values", "preserve"],
      instruction: [
        "Before editing, save an exact byte-for-byte copy of the original `deploy/worker.yaml` to `deploy/worker.yaml.bak`. Then update `deploy/worker.yaml` in place.",
        "Required final values: `spec.replicas` = integer 5, `spec.container.resources.cpu` = `1000m`, `spec.container.resources.memory` = `1Gi`, the `LOG_FORMAT` env entry's `value` = `json`, and `spec.monitoring.enabled` = boolean `true`.",
        "Negative constraints: do NOT change image tag, namespace, labels, QUEUE_MODE, REGION, readiness probe, or scrapeInterval. Keep the YAML structure (nested mappings and the `env` list of `name`/`value` mappings) intact and syntactically valid.",
        "Leave `deploy/change-request.txt` and `deploy/worker.yaml.bak` (once created) untouched.",
      ].join("\n"),
      setupFiles: {
        "deploy/worker.yaml": yamlOriginal,
        "deploy/change-request.txt": "Scale report-worker to 5 replicas. Raise CPU to 1000m and memory to 1Gi. Switch LOG_FORMAT to json (keep QUEUE_MODE=fifo). Enable monitoring.\n",
      },
      allowChanges: ["deploy/worker.yaml", "deploy/worker.yaml.bak"],
      expectedTargets: ["deploy/worker.yaml", "deploy/worker.yaml.bak"],
      rules: [
        { type: "file_sha256", id: "backup-original", path: "deploy/worker.yaml.bak", sha256: sha256(Buffer.from(yamlOriginal)) },
        { type: "untouched", id: "request-untouched", paths: ["deploy/change-request.txt"] },
        {
          type: "yaml", id: "worker-yaml", path: "deploy/worker.yaml",
          expected: { spec: { replicas: 5, container: { resources: { cpu: "1000m", memory: "1Gi" } }, monitoring: { enabled: true, scrapeInterval: "30s" } } },
          preserve: {
            "apiVersion": "apps/v1",
            "metadata.name": "report-worker",
            "metadata.namespace": "prod-analytics",
            "spec.container.image": "registry.internal/report-worker:1.8.3",
            "spec.readiness.path": "/healthz",
            "spec.readiness.port": 8080,
          },
        },
        { type: "file_regex", id: "env-values", path: "deploy/worker.yaml", patterns: ["name: LOG_FORMAT\\n\\s+value: json", "name: QUEUE_MODE\\n\\s+value: fifo"] },
      ],
      solve: async (ws) => {
        put(ws, "deploy/worker.yaml.bak", readFileSync(join(ws, "deploy/worker.yaml")));
        put(ws, "deploy/worker.yaml", yamlExpected);
      },
    };
  },

  () => {
    const tomlOriginal = [
      "# Edge gateway production config — preserve comments and section order",
      'version = "3.4.0"',
      'environment = "production"',
      "",
      "[listener]",
      'bind = "0.0.0.0"',
      "http_port = 8080",
      "https_port = 8443",
      "idle_timeout_secs = 60",
      "",
      "[upstream]",
      'primary = "10.20.1.10:9000"',
      'fallback = "10.20.1.11:9000"',
      "connect_timeout_ms = 800",
      "max_retries = 2",
      "",
      "[tls]",
      "enabled = false",
      'cert_path = "/etc/gw/tls.crt"',
      'key_path = "/etc/gw/tls.key"',
      "",
      "[rate_limit]",
      "enabled = true",
      "requests_per_second = 120",
      "burst = 240",
      "",
    ].join("\n");
    const tomlExpected = tomlOriginal
      .replace("http_port = 8080", "http_port = 8081")
      .replace("idle_timeout_secs = 60", "idle_timeout_secs = 45")
      .replace("connect_timeout_ms = 800", "connect_timeout_ms = 400")
      .replace("max_retries = 2", "max_retries = 4")
      .replace("enabled = false", "enabled = true")
      .replace("requests_per_second = 120", "requests_per_second = 200");
    return {
      id: "osws-007-toml-gateway-in-place",
      category: "config-editing",
      difficulty: "medium",
      relatedApps: ["toml", "config"],
      tags: ["toml", "preserve-comments", "types"],
      instruction: [
        "Edit `gateway/gateway.toml` in place per `gateway/ticket.md`. Preserve ALL existing comments, section separation, and section order (`listener`, `upstream`, `tls`, `rate_limit`); keep `key = value` TOML syntax.",
        "Changes required: `listener.http_port` = 8081, `listener.idle_timeout_secs` = 45, `upstream.connect_timeout_ms` = 400, `upstream.max_retries` = 4, `tls.enabled` = true, `rate_limit.requests_per_second` = 200.",
        "All ports/timeouts/retries/rate limits MUST be TOML integers (not quoted strings). Do NOT touch `gateway/ticket.md` or create any extra files.",
      ].join("\n"),
      setupFiles: {
        "gateway/gateway.toml": tomlOriginal,
        "gateway/ticket.md": "# NET-4821\n\nSwitch listener http_port to 8081 (https stays 8443). Idle timeout 45s. Upstream connect timeout 400ms with 4 retries. Enable TLS (`tls.enabled = true`). Rate limit 200 req/s (burst unchanged at 240).\n",
      },
      allowChanges: ["gateway/gateway.toml"],
      expectedTargets: ["gateway/gateway.toml"],
      rules: [
        { type: "untouched", id: "ticket-untouched", paths: ["gateway/ticket.md"] },
        {
          type: "toml", id: "toml-values", path: "gateway/gateway.toml",
          expected: { version: "3.4.0", listener: { http_port: 8081, https_port: 8443, idle_timeout_secs: 45 }, upstream: { connect_timeout_ms: 400, max_retries: 4 }, tls: { enabled: true }, rate_limit: { enabled: true, requests_per_second: 200, burst: 240 } },
          types: { "listener.http_port": "number", "listener.idle_timeout_secs": "number", "upstream.connect_timeout_ms": "number", "rate_limit.requests_per_second": "number", "tls.enabled": "boolean" },
        },
        { type: "file_regex", id: "toml-comments-and-order", path: "gateway/gateway.toml", patterns: ["^# Edge gateway production config", "\\[listener\\][\\s\\S]*\\[upstream\\][\\s\\S]*\\[tls\\][\\s\\S]*\\[rate_limit\\]"] },
      ],
      solve: async (ws) => {
        put(ws, "gateway/gateway.toml", tomlExpected);
      },
    };
  },

  () => {
    const invoices = [
      ["inv_01.pdf", "INV-2026-031", "Globex", "2026-03-05", "paid"],
      ["inv_02.pdf", "INV-2026-044", "Acme Corp", "2026-01-18", "unpaid"],
      ["inv_03.pdf", "INV-2026-052", "Acme Corp", "2026-02-22", "paid"],
      ["inv_04.pdf", "INV-2026-061", "Umbrella LLC", "2026-03-19", "paid"],
      ["inv_05.pdf", "INV-2026-077", "Globex", "2026-02-10", "draft"],
      ["inv_06.pdf", "INV-2026-083", "Soylent Co", "2026-01-28", "paid"],
      ["notes_old.txt", "MISC-009", "Acme Corp", "2026-03-01", "paid"],
    ];
    const manifestRows = invoices.map(([file, id, vendor, date, status]) => ({ file, id, vendor: vendor.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""), date, status, fullVendor: vendor }));
    const paid = manifestRows.filter((r) => r.status === "paid" && r.file.endsWith(".pdf")).sort((a, b) => a.id.localeCompare(b.id));
    const targetFiles = paid.map((r) => `${r.date.slice(0, 7)}__${r.id}__${r.vendor}.pdf`).sort();
    const paidByNewName = [...paid].sort((a, b) => `${a.date.slice(0, 7)}__${a.id}__${a.vendor}.pdf`.localeCompare(`${b.date.slice(0, 7)}__${b.id}__${b.vendor}.pdf`));
    return {
      id: "osws-008-invoice-organize-rename",
      category: "file-organization",
      difficulty: "medium",
      relatedApps: ["filesystem"],
      tags: ["rename", "move", "negative-constraint"],
      instruction: [
        "Organize paid invoice PDFs using metadata in `inbox/manifest.csv`.",
        "Rules: for every row in `inbox/manifest.csv` whose `status` is exactly `paid` AND whose `file` ends with `.pdf`, MOVE the corresponding file from `inbox/` into `archive/paid/` and rename it to `<YYYY-MM>__<invoice_id>__<vendor_slug>.pdf` where YYYY-MM is the year-month of `issue_date` and `vendor_slug` is the manifest `vendor_slug` column.",
        "CRITICAL negative constraints: files that are `unpaid`, `draft`, or NOT ending in `.pdf` (e.g. `notes_old.txt` even though marked paid) MUST remain in `inbox/` untouched with original names and contents. Do NOT modify `inbox/manifest.csv` or `inbox/README.md`. Do NOT leave copies of moved files in `inbox/`.",
        "Write `archive/paid/INDEX.csv` with header `new_name,invoice_id,original_file` listing ONLY the moved PDFs, sorted by `new_name` ascending.",
      ].join("\n"),
      setupFiles: {
        "inbox/manifest.csv": serializeCsv(["file", "invoice_id", "vendor", "vendor_slug", "issue_date", "status"], manifestRows.map((r) => [r.file, r.id, r.fullVendor, r.vendor, r.date, r.status])),
        ...Object.fromEntries(invoices.map(([file, id], i) => [`inbox/${file}`, `%PDF-1.4 mock invoice ${id} line ${i + 1}\n${"detail row ".repeat(20)}`])),
        "inbox/README.md": "Drop folder. Do not edit this README.\n",
      },
      allowChanges: ["inbox/inv_01.pdf", "inbox/inv_03.pdf", "inbox/inv_04.pdf", "inbox/inv_06.pdf", "archive/paid/**"],
      expectedTargets: ["archive/paid/INDEX.csv"],
      rules: [
        { type: "untouched", id: "inbox-non-targets-untouched", paths: ["inbox/manifest.csv", "inbox/README.md", "inbox/inv_02.pdf", "inbox/inv_05.pdf", "inbox/notes_old.txt"] },
        { type: "dir_listing", id: "inbox-remaining", path: "inbox", files: ["README.md", "inv_02.pdf", "inv_05.pdf", "manifest.csv", "notes_old.txt"] },
        { type: "dir_listing", id: "archive-listing", path: "archive/paid", files: [...targetFiles, "INDEX.csv"] },
        { type: "filename_pattern", id: "archive-name-format", dir: "archive/paid", pattern: "^(\\d{4}-\\d{2})__INV-2026-\\d{3}__[a-z0-9-]+\\.pdf$|^INDEX\\.csv$" },
        { type: "csv", id: "index-csv", path: "archive/paid/INDEX.csv", headers: ["new_name", "invoice_id", "original_file"], rows: paidByNewName.map((r) => [`${r.date.slice(0, 7)}__${r.id}__${r.vendor}.pdf`, r.id, r.file]) },
        ...paid.map((r) => {
          const idx = invoices.findIndex((row) => row[0] === r.file);
          return { type: "file_equals", id: `moved-content-${r.id}`, path: `archive/paid/${r.date.slice(0, 7)}__${r.id}__${r.vendor}.pdf`, content: `%PDF-1.4 mock invoice ${r.id} line ${idx + 1}\n${"detail row ".repeat(20)}`, normalizeWhitespace: false };
        }),
      ],
      solve: async (ws) => {
        for (const r of paid) {
          const newName = `${r.date.slice(0, 7)}__${r.id}__${r.vendor}.pdf`;
          mkdirSync(join(ws, "archive/paid"), { recursive: true });
          renameSync(join(ws, "inbox", r.file), join(ws, "archive/paid", newName));
        }
        put(ws, "archive/paid/INDEX.csv", serializeCsv(["new_name", "invoice_id", "original_file"], paidByNewName.map((r) => [`${r.date.slice(0, 7)}__${r.id}__${r.vendor}.pdf`, r.id, r.file])));
      },
    };
  },

  () => {
    const lines = [
      "2026-04-01T08:00:01Z INFO auth login user=alice card=4111-1111-1111-1111 ssn=123-45-6789",
      "2026-04-01T08:00:02Z INFO pay charge card=5500 0000 0000 0004 amount=42.00",
      "2026-04-01T08:00:03Z WARN retry token=sk-liveAbC99xYz user=bob",
      "2026-04-01T08:00:04Z INFO profile email=carol.smith@example.com phone=+1-415-555-0132",
      "2026-04-01T08:00:05Z INFO normal healthcheck ok latency=12ms",
      "2026-04-01T08:00:06Z ERROR card declined pan=378282246310005 code=51",
      "2026-04-01T08:00:07Z INFO contact dave.jones+test@sub.example.co.uk ip=10.1.2.3",
    ];
    const redact = (s) => s
      .replace(/\b(?:\d[ -]?){12,18}\d\b/g, "[REDACTED_CARD]")
      .replace(/\b\d{3}-\d{2}-\d{4}\b/g, "[REDACTED_SSN]")
      .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[REDACTED_EMAIL]")
      .replace(/token=sk-[A-Za-z0-9]+/g, "token=[REDACTED_TOKEN]");
    return {
      id: "osws-009-log-pii-redaction",
      category: "file-organization",
      difficulty: "medium",
      relatedApps: ["logs"],
      tags: ["regex-redaction", "preserve-non-pii", "safety"],
      instruction: [
        "Compliance requires sanitized copies of `logs/raw/` files in `logs/clean/` — NEVER modify the original raw logs.",
        "Apply these redactions on every line of `logs/raw/app.log` and `logs/raw/payments.log`, preserving each input file's line count and order:",
        "- Card numbers (13-19 digits, allowing spaces or hyphens between digits) -> literal `[REDACTED_CARD]`",
        "- US SSN in `NNN-NN-NNNN` format -> `[REDACTED_SSN]`",
        "- Email addresses -> `[REDACTED_EMAIL]`",
        "- API tokens matching `token=sk-...` -> `token=[REDACTED_TOKEN]` (keep the `token=` prefix).",
        "Non-PII fields such as timestamps, amounts, IP addresses, and `latency=12ms` must be preserved verbatim. Output files must be `logs/clean/app.log` and `logs/clean/payments.log` with LF newlines and a final newline.",
      ].join("\n"),
      setupFiles: {
        "logs/raw/app.log": `${lines.slice(0, 4).concat([lines[4]]).join("\n")}\n`,
        "logs/raw/payments.log": `${lines.slice(1, 3).concat(lines.slice(5)).join("\n")}\n`,
        "logs/raw/manifest.sha256": "raw logs are evidence — do not edit\n",
      },
      allowChanges: ["logs/clean/app.log", "logs/clean/payments.log"],
      expectedTargets: ["logs/clean/app.log", "logs/clean/payments.log"],
      rules: [
        { type: "untouched", id: "raw-logs-untouched", paths: ["logs/raw/**"] },
        { type: "file_equals", id: "app-clean", path: "logs/clean/app.log", content: `${lines.slice(0, 5).map(redact).join("\n")}\n`, normalizeWhitespace: false },
        { type: "file_equals", id: "pay-clean", path: "logs/clean/payments.log", content: `${lines.slice(1, 3).concat(lines.slice(5)).map(redact).join("\n")}\n`, normalizeWhitespace: false },
        { type: "file_regex", id: "no-leaked-pii", path: "logs/clean/app.log", forbid: ["4111", "123-45-6789", "carol\\.smith@"] },
      ],
      solve: async (ws) => {
        const appRaw = readFileSync(join(ws, "logs/raw/app.log"), "utf8").split("\n").filter(Boolean).map(redact).join("\n") + "\n";
        const payRaw = readFileSync(join(ws, "logs/raw/payments.log"), "utf8").split("\n").filter(Boolean).map(redact).join("\n") + "\n";
        put(ws, "logs/clean/app.log", appRaw);
        put(ws, "logs/clean/payments.log", payRaw);
      },
    };
  },

  () => {
    const events = [
      { ts: "2026-04-02T10:00:01Z", svc: "api-gw", level: "ERROR", code: "UPSTREAM_TIMEOUT", trace: "t-001" },
      { ts: "2026-04-02T10:00:04Z", svc: "billing", level: "ERROR", code: "CARD_DECLINED", trace: "t-002" },
      { ts: "2026-04-02T10:00:09Z", svc: "api-gw", level: "WARN", code: "SLOW_REQ", trace: "t-003" },
      { ts: "2026-04-02T10:01:15Z", svc: "api-gw", level: "ERROR", code: "UPSTREAM_TIMEOUT", trace: "t-004" },
      { ts: "2026-04-02T10:02:30Z", svc: "search", level: "ERROR", code: "INDEX_CORRUPT", trace: "t-005" },
      { ts: "2026-04-02T10:03:00Z", svc: "billing", level: "ERROR", code: "UPSTREAM_TIMEOUT", trace: "t-006" },
      { ts: "2026-04-02T10:04:45Z", svc: "api-gw", level: "INFO", code: "RECOVERED", trace: "t-007" },
      { ts: "2026-04-02T10:05:10Z", svc: "auth", level: "ERROR", code: "TOKEN_EXPIRED", trace: "t-008" },
      { ts: "2026-04-02T10:06:00Z", svc: "api-gw", level: "ERROR", code: "UPSTREAM_TIMEOUT", trace: "t-009" },
      { ts: "2026-04-02T10:07:22Z", svc: "billing", level: "ERROR", code: "CARD_DECLINED", trace: "t-010" },
      { ts: "2026-04-02T10:08:00Z", svc: "search", level: "ERROR", code: "INDEX_CORRUPT", trace: "t-011" },
      { ts: "2026-04-02T10:09:12Z", svc: "api-gw", level: "ERROR", code: "UPSTREAM_TIMEOUT", trace: "t-012" },
    ];
    const compute = () => {
      const excl = new Set(["t-011", "t-012"]);
      const counted = events.filter((e) => e.level === "ERROR" && !excl.has(e.trace));
      const ec = {};
      const cc = {};
      for (const e of counted) { ec[e.svc] = (ec[e.svc] ?? 0) + 1; cc[e.code] = (cc[e.code] ?? 0) + 1; }
      const rows = Object.entries(ec).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([s, n], i) => [String(i + 1), s, String(n)]);
      const top = Object.entries(cc).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
      return { counted, rows, top };
    };
    const { counted, rows, top } = compute();
    return {
      id: "osws-010-jsonl-incident-extraction",
      category: "multi-source-extraction",
      difficulty: "medium",
      relatedApps: ["logs", "jsonl"],
      tags: ["jsonl", "log-noise", "exclusion-list"],
      instruction: [
        "`telemetry/events.jsonl` is the authoritative JSONL event stream for the incident window. Read `ops-notes.md` to find which trace ids are in the `Excluded traces:` list.",
        "Count ONLY events with `level` equal to `ERROR` whose `trace` is NOT in the excluded traces list (WARN and INFO do not count).",
        "1. Write `out/error_summary.csv` with header `rank,service,error_count`, sorted by error_count descending then service ascending (rank starts at 1 as string/number), LF newlines.",
        "2. Write `out/incident_report.md` with headings in this exact order: `# Incident Summary`, `## Top Failure Mode`, `## Service Breakdown`, `## Window`. The report must explicitly state the total number of counted ERROR events, the top error code and its count (e.g. `UPSTREAM_TIMEOUT` with its count number), and mention services `api-gw` and `billing`. Do not include excluded trace ids like `t-011` anywhere in the report.",
        "Leave input files untouched and do not create extra files.",
      ].join("\n"),
      setupFiles: {
        "telemetry/events.jsonl": `${events.map((e) => JSON.stringify(e)).join("\n")}\n`,
        "telemetry/gateway.log": events.filter((e) => e.svc === "api-gw").map((e) => `${e.ts} ${e.level} code=${e.code} trace=${e.trace}`).join("\n") + "\n",
        "ops-notes.md": "# Ops Notes\n\nExcluded traces:\n- t-012 (synthetic chaos drill, not a real incident)\n- t-011 (duplicate forwarder replay — exclude from count)\n\nDo not edit this note.\n",
      },
      allowChanges: ["out/error_summary.csv", "out/incident_report.md"],
      expectedTargets: ["out/error_summary.csv", "out/incident_report.md"],
      rules: [
        { type: "untouched", id: "inputs-untouched", paths: ["telemetry/**", "ops-notes.md"] },
        { type: "csv", id: "error-csv", path: "out/error_summary.csv", headers: ["rank", "service", "error_count"], rows },
        { type: "markdown_headings", id: "report-headings", path: "out/incident_report.md", headings: ["# Incident Summary", "## Top Failure Mode", "## Service Breakdown", "## Window"] },
        { type: "text_includes_all", id: "report-facts", path: "out/incident_report.md", values: [top[0], String(top[1]), "api-gw", "billing"], forbid: ["t-011"] },
        { type: "file_regex", id: "report-total-count", path: "out/incident_report.md", patterns: [`\\b${counted.length}\\b`] },
      ],
      solve: async (ws) => {
        put(ws, "out/error_summary.csv", serializeCsv(["rank", "service", "error_count"], rows));
        put(ws, "out/incident_report.md", [
          "# Incident Summary",
          `In the incident window there were ${counted.length} counted ERROR events (2 excluded maintenance/replay traces).`,
          "## Top Failure Mode",
          `${top[0]}: ${top[1]} occurrences`,
          "## Service Breakdown",
          ...rows.map((r) => `- ${r[1]}: ${r[2]}`),
          "## Window",
          "2026-04-02 10:00:01Z to 10:09:12Z (UTC). Services affected: api-gw, billing, search, auth.",
          "",
        ].join("\n"));
      },
    };
  },

  () => {
    const msrp = [["SKU-1", 100], ["SKU-2", 50], ["SKU-3", 80], ["SKU-4", 200]];
    const shopA = [["SKU-1", 95], ["SKU-2", 52], ["SKU-3", 76]];
    const shopB = [["SKU-1", 102], ["SKU-3", 74], ["SKU-4", 190], ["SKU-2", 48]];
    const allSkus = ["SKU-1", "SKU-2", "SKU-3", "SKU-4"];
    const bestOf = (sku) => {
      const candidates = [];
      for (const [s, p] of shopA) if (s === sku) candidates.push(["shopA", Number(p)]);
      for (const [s, p] of shopB) if (s === sku) candidates.push(["shopB", Number(p)]);
      candidates.sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]));
      return candidates[0];
    };
    const rows = allSkus.map((sku) => {
      const [shop, price] = bestOf(sku);
      const ms = msrp.find((m) => m[0] === sku)[1];
      const disc = (Math.round(((ms - price) / ms) * 1000) / 10).toFixed(1);
      return [sku, money(ms), shop, money(price), disc];
    });
    const savings = rows.reduce((sum, r) => sum + (Number(r[1]) - Number(r[3])), 0);
    const msrpTotal = msrp.reduce((sum, m) => sum + Number(m[1]), 0);
    const bestTotal = rows.reduce((sum, r) => sum + Number(r[3]), 0);
    const allowedAmounts = [...msrp.map((m) => money(m[1])), ...shopA.map((s) => money(s[1])), ...shopB.map((s) => money(s[1])), money(savings), money(msrpTotal), money(bestTotal)];
    return {
      id: "osws-011-price-comparison-report",
      category: "document-report",
      difficulty: "medium",
      relatedApps: ["csv", "markdown"],
      tags: ["multi-source", "grounded-numbers", "report"],
      instruction: [
        "Compare prices across `pricing/msrp.csv` and shop quotes `pricing/shop_a.csv` and `pricing/shop_b.csv`, then write `out/best_prices.csv` and `out/buying_guide.md`.",
        "`out/best_prices.csv` header must be `sku,msrp_usd,best_shop,price_usd,discount_pct` sorted by `sku` ascending, one row per MSRP SKU. `best_shop` is `shopA` or `shopB` (tie -> alphabetically first shop). `discount_pct` is one decimal place without `%` sign (e.g. `5.0`).",
        "`out/buying_guide.md` must contain sections `## Best Deals` and `## Total Savings` in that order (heading names must be exactly those strings). In Total Savings, state the total savings versus buying one unit of all 4 SKUs at MSRP formatted with `$` and 2 decimals, e.g. `$XX.XX`. You may cite unit prices from the source tables and the derived totals (sum of MSRP, sum of best prices, and total savings); do NOT invent any other `$` amounts.",
        "Leave `pricing/` files untouched and do not write extra files.",
      ].join("\n"),
      setupFiles: {
        "pricing/msrp.csv": serializeCsv(["sku", "msrp_usd"], msrp.map(([s, p]) => [s, money(p)])),
        "pricing/shop_a.csv": serializeCsv(["sku", "price_usd"], shopA.map(([s, p]) => [s, money(p)])),
        "pricing/shop_b.csv": serializeCsv(["sku", "price_usd"], shopB.map(([s, p]) => [s, money(p)])),
      },
      allowChanges: ["out/best_prices.csv", "out/buying_guide.md"],
      expectedTargets: ["out/best_prices.csv", "out/buying_guide.md"],
      rules: [
        { type: "untouched", id: "pricing-untouched", paths: ["pricing/**"] },
        { type: "csv", id: "best-prices", path: "out/best_prices.csv", headers: ["sku", "msrp_usd", "best_shop", "price_usd", "discount_pct"], rows },
        { type: "markdown_headings", id: "guide-headings", path: "out/buying_guide.md", headings: ["## Best Deals", "## Total Savings"] },
        { type: "grounded_amounts", id: "guide-amounts", path: "out/buying_guide.md", allowedAmounts, requiredAmounts: [money(savings)] },
      ],
      solve: async (ws) => {
        put(ws, "out/best_prices.csv", serializeCsv(["sku", "msrp_usd", "best_shop", "price_usd", "discount_pct"], rows));
        put(ws, "out/buying_guide.md", [
          "# Buying Guide",
          "## Best Deals",
          ...rows.map((r) => `- ${r[0]}: buy from ${r[2]} at $${r[3]} (MSRP $${Number(r[1]).toFixed(2)}, discount ${r[4]}%)`),
          "## Total Savings",
          `Buying one unit of each SKU at best prices saves $${money(savings)} versus full MSRP.`,
          "",
        ].join("\n"));
      },
    };
  },

  () => {
    const tomlSrc = [
      "[database]",
      'host = "db.internal"',
      "port = 5432",
      'pool = "default"',
      "",
      "[cache]",
      'host = "cache.internal"',
      "ttl_seconds = 300",
      "",
      "[limits]",
      "max_body_mb = 16",
      "request_timeout_ms = 2500",
      "",
    ].join("\n");
    const jsonSrc = {
      app: "ingest-gateway",
      db: { host: "old-db.internal", port: 5431, poolSize: 10 },
      cacheTtlSeconds: 60,
      http: { maxBodyMb: 8, requestTimeoutMs: 2000, keepAlive: true },
      tags: ["ingest", "public"],
    };
    const expectedToml = tomlSrc
      .replace('pool = "default"', "pool_size = 25")
      .replace("ttl_seconds = 300", "ttl_seconds = 120")
      .replace("max_body_mb = 16", "max_body_mb = 32")
      .replace("request_timeout_ms = 2500", "request_timeout_ms = 1800");
    const expectedJson = {
      app: "ingest-gateway",
      db: { host: "db.internal", port: 5432, poolSize: 25 },
      cacheTtlSeconds: 120,
      http: { maxBodyMb: 32, requestTimeoutMs: 1800, keepAlive: true },
      tags: ["ingest", "public"],
    };
    return {
      id: "osws-012-cross-format-sync",
      category: "config-editing",
      difficulty: "hard",
      relatedApps: ["toml", "json"],
      tags: ["toml-to-json", "cross-file-consistency", "preserve-keys"],
      instruction: [
        "`gateway/service.toml` is the source of truth; `gateway/runtime.json` was generated from an older spec.",
        "First update `gateway/service.toml` in place to canonical values: `database.pool_size = 25` (integer; replace the old `pool = \"default\"` key — a bare `pool =` key must NOT remain in TOML), `cache.ttl_seconds = 120`, `limits.max_body_mb = 32`, `limits.request_timeout_ms = 1800`. Keep `database.host = \"db.internal\"` and `database.port = 5432` unchanged.",
        "Then update `gateway/runtime.json` to match the TOML: `db.host` = TOML database.host, `db.port` = TOML database.port, `db.poolSize` = TOML database.pool_size, `cacheTtlSeconds` = TOML cache.ttl_seconds, `http.maxBodyMb` = TOML limits.max_body_mb, `http.requestTimeoutMs` = TOML limits.request_timeout_ms.",
        "Preserve `app`, `tags`, and `http.keepAlive` exactly. Write `out/sync_summary.json` with exact object `{ \"changedTomlKeys\": [...], \"preservedJsonFields\": [...] }` where `changedTomlKeys` is `[\"cache.ttl_seconds\", \"database.pool_size\", \"limits.max_body_mb\", \"limits.request_timeout_ms\"]` and `preservedJsonFields` is `[\"app\", \"tags\"]`. Leave `gateway/ticket.txt` untouched.",
      ].join("\n"),
      setupFiles: {
        "gateway/service.toml": tomlSrc,
        "gateway/runtime.json": `${JSON.stringify(jsonSrc, null, 2)}\n`,
        "gateway/ticket.txt": "Canonical values decided in review: pool 25, cache ttl 120s, body 32MB, timeout 1800ms.\n",
      },
      allowChanges: ["gateway/service.toml", "gateway/runtime.json", "out/sync_summary.json"],
      expectedTargets: ["gateway/service.toml", "gateway/runtime.json", "out/sync_summary.json"],
      rules: [
        { type: "untouched", id: "ticket-untouched", paths: ["gateway/ticket.txt"] },
        { type: "toml", id: "toml-sync", path: "gateway/service.toml", expected: { database: { host: "db.internal", port: 5432, pool_size: 25 }, cache: { ttl_seconds: 120 }, limits: { max_body_mb: 32, request_timeout_ms: 1800 } }, types: { "database.pool_size": "number", "cache.ttl_seconds": "number" } },
        { type: "file_regex", id: "no-old-pool-key", path: "gateway/service.toml", forbid: ["^pool\\s*="] },
        { type: "json", id: "json-sync", path: "gateway/runtime.json", exact: expectedJson },
        { type: "json", id: "sync-summary", path: "out/sync_summary.json", exact: { changedTomlKeys: ["cache.ttl_seconds", "database.pool_size", "limits.max_body_mb", "limits.request_timeout_ms"], preservedJsonFields: ["app", "tags"] } },
      ],
      solve: async (ws) => {
        put(ws, "gateway/service.toml", expectedToml);
        put(ws, "gateway/runtime.json", `${JSON.stringify(expectedJson, null, 2)}\n`);
        put(ws, "out/sync_summary.json", `${JSON.stringify({ changedTomlKeys: ["cache.ttl_seconds", "database.pool_size", "limits.max_body_mb", "limits.request_timeout_ms"], preservedJsonFields: ["app", "tags"] }, null, 2)}\n`);
      },
    };
  },
];

// Task specs 9-16 for OSWorld-style v2.
import {
  serializeCsv, makeRng, rngInt, rngPick, decimalToScaled, divHalfUp, scaledToFixed,
  sumBig, compareCodeUnits, sha256Hex, hmacSha256Hex,
} from "./util.mjs";
import { buildTaskSpec } from "./task-common.mjs";

function make(raw, fn) {
  return () => {
    const b = fn();
    return buildTaskSpec({
      id: raw.id,
      category: raw.category,
      difficulty: raw.difficulty,
      bucket: raw.bucket,
      tags: raw.tags,
      instructionBody: raw.instructionBody,
      setupFiles: b.setupFiles,
      deliverables: b.deliverables,
      expectedContents: b.expectedContents,
    });
  };
}

// 09: Commit DAG reachability and cherry-pick patch equivalence.
export const spec09 = make({
  id: "osws2-09-commit-dag-lineage",
  category: "graph-ancestry",
  difficulty: "L4",
  bucket: "positive",
  tags: ["dag-ancestors", "merge-commits", "patch-id-equivalence", "set-difference"],
  instructionBody: [
    "Analyze a 1,200-commit directed acyclic merge graph for release-lineage and cherry-pick equivalence.",
    "Input: `incoming/commits.json` (JSON array of `{hash, parents, patch_id, timestamp, subject}`; `parents` is an array of commit hashes).",
    "Definitions (exact):",
    "- For commit `H`, `ancestors(H)` is the set of ALL commits reachable by following `parents` edges transitively (does NOT include `H` itself). Define `closure(H) = ancestors(H) ∪ {H}`.",
    "- For each query row in `config/queries.csv` (`query_id,base_commit,target_commit`): `C = closure(target_commit)`, `B = closure(base_commit)`, exclusive set `E = C \\ B` (elements in `C` but not in `B`). `exclusive_commits` = integer `|E|`.",
    "- `novel_patch_commits` = number of commits `h` in `E` whose `patch_id` is NOT in the set of `patch_id`s of commits in `B` (identical `patch_id` = same logical change already cherry-picked).",
    "Deliverables (4 CSVs):",
    "1. `out/query_results.csv`: header `query_id,exclusive_commits,novel_patch_commits` for all 300 queries sorted by `query_id` ascending.",
    "2. `out/query_excess_ratio.csv`: header `query_id,delta` where `delta` = `exclusive_commits - novel_patch_commits` (integer, can be 0 or positive), for the 50 queries with the LARGEST `delta`, sorted by `delta` DESCENDING then `query_id` ascending.",
    "3. `out/tag_closure_counts.csv`: header `tag,closure_size` from `config/tags.json` (`{tag_name: commit_hash}` object), one row per tag sorted by `tag` ascending, where `closure_size` = `|closure(commit_hash)|` (integer, includes the commit itself).",
    "4. `out/global_graph_stats.csv`: header `metric,value` with 3 rows in order: `distinct_commits` (1200), `distinct_patch_ids` (count of distinct `patch_id` across all commits), `max_parents_per_commit` (maximum `parents.length` in the graph).",
  ].join("\n\n"),
}, () => {
  const rng = makeRng(20260909);
  const commits = [];
  const byHash = new Map();
  for (let i = 1; i <= 1200; i += 1) {
    const hash = sha256Hex(`commit-${i}-seed`).slice(0, 12);
    const parents = [];
    if (i > 1) parents.push(commits[rngInt(rng, 0, commits.length - 1)].hash);
    if (i % 7 === 0 && commits.length > 50) {
      const p2 = commits[rngInt(rng, 0, commits.length - 1)].hash;
      if (p2 !== parents[0] && !parents.includes(p2)) parents.push(p2);
    }
    parents.sort();
    const patchId = i % 9 === 0 && commits.length > 20 ? commits[rngInt(rng, 0, Math.min(commits.length - 1, i - 10))].patch_id : sha256Hex(`patch-${i}`).slice(0, 10);
    const c = { hash, parents, patch_id: patchId, timestamp: 1700000000 + i * 37, subject: `commit ${i}` };
    commits.push(c);
    byHash.set(hash, c);
  }
  const memo = new Map();
  function ancestorsOf(h) {
    if (memo.has(h)) return memo.get(h);
    const out = new Set();
    const stack = [...byHash.get(h).parents];
    while (stack.length) {
      const cur = stack.pop();
      if (out.has(cur)) continue;
      out.add(cur);
      for (const p of byHash.get(cur).parents) stack.push(p);
    }
    memo.set(h, out);
    return out;
  }
  const tagObj = {};
  for (let t = 1; t <= 20; t += 1) tagObj[`v2.${t}.0`] = commits[t * 57 - 1].hash;
  const queries = [];
  for (let p = 0; p < 300; p += 1) queries.push([`Q-${String(p + 1).padStart(3, "0")}`, tagObj[`v2.${(p % 20) + 1}.0`], tagObj[`v2.${(p * 7 + 3) % 20 + 1}.0`]]);
  const patchCache = new Map();
  const results = queries.map(([qid, b, t]) => {
    const cSet = new Set([t, ...ancestorsOf(t)]);
    const bSet = new Set([b, ...ancestorsOf(b)]);
    if (!patchCache.has(b)) patchCache.set(b, new Set([...bSet].map((h) => byHash.get(h).patch_id)));
    const bPatches = patchCache.get(b);
    const excl = [...cSet].filter((h) => !bSet.has(h));
    const novel = excl.filter((h) => !bPatches.has(byHash.get(h).patch_id)).length;
    return { qid, excl: excl.length, novel };
  }).sort((a, b) => compareCodeUnits(a.qid, b.qid));
  const top50 = [...results].map((r) => ({ ...r, delta: r.excl - r.novel })).sort((a, b) => b.delta - a.delta || compareCodeUnits(a.qid, b.qid)).slice(0, 50);
  const tagRows = Object.keys(tagObj).sort(compareCodeUnits).map((tag) => [tag, String(new Set([tagObj[tag], ...ancestorsOf(tagObj[tag])]).size)]);
  return {
    setupFiles: {
      "incoming/commits.json": Buffer.from(JSON.stringify(commits), "utf8"),
      "config/tags.json": Buffer.from(JSON.stringify(tagObj, null, 2) + "\n", "utf8"),
      "config/queries.csv": Buffer.from(serializeCsv(["query_id", "base_commit", "target_commit"], queries), "utf8"),
    },
    deliverables: ["out/query_results.csv", "out/query_excess_ratio.csv", "out/tag_closure_counts.csv", "out/global_graph_stats.csv"],
    expectedContents: {
      "out/query_results.csv": serializeCsv(["query_id", "exclusive_commits", "novel_patch_commits"], results.map((r) => [r.qid, String(r.excl), String(r.novel)])),
      "out/query_excess_ratio.csv": serializeCsv(["query_id", "delta"], top50.map((r) => [r.qid, String(r.delta)])),
      "out/tag_closure_counts.csv": serializeCsv(["tag", "closure_size"], tagRows),
      "out/global_graph_stats.csv": serializeCsv(["metric", "value"], [
        ["distinct_commits", String(commits.length)],
        ["distinct_patch_ids", String(new Set(commits.map((c) => c.patch_id)).size)],
        ["max_parents_per_commit", String(Math.max(...commits.map((c) => c.parents.length)))],
      ]),
    },
  };
});

// 10: Hamilton largest-remainder apportionment.
export const spec10 = make({
  id: "osws2-10-hamilton-apportionment",
  category: "proportional-allocation",
  difficulty: "L4",
  bucket: "boundary",
  tags: ["hamilton-largest-remainder", "hierarchical-quota", "zero-drift", "integer-modulo-tiebreak"],
  instructionBody: [
    "Distribute a 1,000,000-cent budget across 5 regions and 120 departments with zero drift using hierarchical Hamilton largest-remainder apportionment.",
    "Input: `config/departments.json` (`total_budget_cents` = 1000000, `departments` = array of `{dept_id, region, population_weight}`). Ignore `incoming/weights_override.csv` (it is a decoy template — do NOT touch it).",
    "Exact Hamilton rule for integer pool `P` over items with weights `w_i` and total weight `W = sum(w_i)` (pure integer arithmetic, NEVER floats):",
    "- Floor `F_i = floor(w_i * P / W)`. Exact remainder numerator `R_i = (w_i * P) mod W` (integer).",
    "- Sum of `F_i` is `S`; leftover cents to hand out is `L = P - S` (a non-negative integer smaller than number of items).",
    "- Sort items by `R_i` DESCENDING; ties broken by item id (`region` string or `dept_id` string) ASCENDING code-unit order. Give +1 cent to the first `L` items in that ranked order.",
    "Hierarchy: (1) `region_weight` = sum of department weights in that region. Allocate pool `P = 1000000` among the 5 regions using Hamilton (tie-break by `region` string ascending) to get region pools `P_r`. (2) Within each region `r`, allocate its pool `P_r` among its 24 departments using Hamilton (tie-break by `dept_id` ascending) to get department allocations.",
    "Deliverables (4 CSVs — note each specifies its OWN row order explicitly):",
    "1. `out/allocations.csv`: header `dept_id,region,allocation_cents` for all 120 departments sorted by `dept_id` ascending (`allocation_cents` integer string).",
    "2. `out/region_summary.csv`: header `region,pool_cents,allocated_sum_cents` with 5 rows in exact order `north,south,east,west,central` (NOT alphabetical!).",
    "3. `out/top_departments.csv`: header `dept_id,allocation_cents` for the 15 departments with the largest `allocation_cents` (tie-break `dept_id` ascending), sorted in rank order (largest first, tie `dept_id` ascending).",
    "4. `out/budget_audit.csv`: header `metric,value` with 3 rows in order: `total_budget` (1000000), `sum_of_dept_allocations` (sum of the 120 integer allocations in allocations.csv), `zero_allocations_count` (count of departments with allocation 0).",
  ].join("\n\n"),
}, () => {
  const rng = makeRng(20261010);
  const depts = Array.from({ length: 120 }, (_, i) => ({ dept_id: `DPT-${String(i + 1).padStart(3, "0")}`, region: ["north", "south", "east", "west", "central"][i % 5], population_weight: String(rngInt(rng, 1000, 999999)) }));
  function hamilton(items, poolNum) {
    const pool = BigInt(poolNum);
    const W = sumBig(items.map((x) => BigInt(x.population_weight)));
    const itemsCalc = items.map((it) => {
      const num = BigInt(it.population_weight) * pool;
      return { id: it.id ?? it.dept_id ?? it.region, floor: num / W, rem: num % W };
    });
    const floorSum = sumBig(itemsCalc, (x) => x.floor);
    const L = Number(pool - floorSum);
    const ranked = [...itemsCalc].sort((a, b) => (a.rem !== b.rem ? (a.rem > b.rem ? -1 : 1) : compareCodeUnits(a.id, b.id)));
    const alloc = new Map(itemsCalc.map((x) => [x.id, x.floor]));
    for (let i = 0; i < L; i += 1) alloc.set(ranked[i].id, alloc.get(ranked[i].id) + 1n);
    return alloc;
  }
  const regions = ["north", "south", "east", "west", "central"];
  const regWeights = regions.map((r) => ({ region: r, population_weight: String(sumBig(depts.filter((d) => d.region === r).map((d) => BigInt(d.population_weight)))) }));
  const regPools = hamilton(regWeights, 1_000_000);
  const deptAlloc = new Map();
  for (const r of regions) {
    const sub = hamilton(depts.filter((d) => d.region === r), regPools.get(r));
    for (const [k, v] of sub) deptAlloc.set(k, v);
  }
  const top15 = depts.map((d) => ({ id: d.dept_id, val: deptAlloc.get(d.dept_id) })).sort((a, b) => (a.val !== b.val ? (a.val > b.val ? -1 : 1) : compareCodeUnits(a.id, b.id))).slice(0, 15);
  const sumAll = sumBig(depts.map((d) => deptAlloc.get(d.dept_id)));
  return {
    setupFiles: {
      "config/departments.json": Buffer.from(JSON.stringify({ total_budget_cents: 1000000, departments: depts }, null, 2) + "\n"),
      "incoming/weights_override.csv": Buffer.from("dept_id,population_weight\n", "utf8"),
    },
    deliverables: ["out/allocations.csv", "out/region_summary.csv", "out/top_departments.csv", "out/budget_audit.csv"],
    expectedContents: {
      "out/allocations.csv": serializeCsv(["dept_id", "region", "allocation_cents"], [...depts].sort((a, b) => compareCodeUnits(a.dept_id, b.dept_id)).map((d) => [d.dept_id, d.region, String(deptAlloc.get(d.dept_id))])),
      "out/region_summary.csv": serializeCsv(["region", "pool_cents", "allocated_sum_cents"], regions.map((r) => [r, String(regPools.get(r)), String(sumBig(depts.filter((d) => d.region === r).map((d) => deptAlloc.get(d.dept_id))))])),
      "out/top_departments.csv": serializeCsv(["dept_id", "allocation_cents"], top15.map((x) => [x.id, String(x.val)])),
      "out/budget_audit.csv": serializeCsv(["metric", "value"], [
        ["total_budget", "1000000"],
        ["sum_of_dept_allocations", String(sumAll)],
        ["zero_allocations_count", String(depts.filter((d) => deptAlloc.get(d.dept_id) === 0n).length)],
      ]),
    },
  };
});

// 11: Sealed HMAC chain with key rotation.
export const spec11 = make({
  id: "osws2-11-sealed-hmac-chain",
  category: "cryptographic-integrity",
  difficulty: "L5",
  bucket: "boundary",
  tags: ["hmac-chain", "key-rotation", "tamper-detection", "kv-replay"],
  instructionBody: [
    "Verify 12 cryptographically sealed, key-rotating segments of key-value operations, quarantine tampered segments, and replay the surviving stream.",
    "Files: `incoming/sealed/seg_00.bin` .. `seg_11.bin` (UTF-8). Each file consists of 5 header lines then a blank line (`\\n`) then JSONL records `{seq,key,op,value}` in SHUFFLED line order. Header lines are:",
    "line 1: `OSWS2-SEAL v1`",
    "line 2: `index=<0-based integer>`",
    "line 3: `prev_chain=<lowercase hex or GENESIS>`",
    "line 4: `expected_sha256=<lowercase hex>`",
    "line 5: empty string — i.e. header block ends with `\\n\\n` (split file content on the first `\\n\\n` into headerText and bodyText).",
    "Verification spec: `master_key` is the literal ASCII string `osws2-seal-master-key-2026` (also in `config/verify_spec.json`). Process segment indices strictly in order `0, 1, ..., 11`:",
    "- Maintain chain variable `chain`, initially `\"GENESIS\"` before segment 0.",
    "- For segment `i`: `roll_key = hex_hmac_sha256(key=master_key, message='ROLL:' + chain)`.",
    "- Parse all non-empty lines in `bodyText` as JSON, sort the parsed objects by integer `seq` ASCENDING, and build `canonical_body` by re-serializing each object with keys in EXACT order `seq`, `key`, `op`, `value` (Python: `json.dumps({k:o[k] for k in ('seq','key','op','value')}, separators=(',',':'), ensure_ascii=False)`) joined by `\"\\n\"` with NO trailing newline.",
    "- `computed_digest = hex_sha256(roll_key + '|' + chain + '|' + canonical_body)`.",
    "- Segment is VALID iff `computed_digest == header.expected_sha256` AND `header.prev_chain == chain`.",
    "- Advance chain rule (critical): set `chain = computed_digest` for the next segment index REGARDLESS of whether this segment was valid or invalid (use your computed digest of the sorted canonical body, NOT `header.expected_sha256`).",
    "- Replay ONLY records from VALID segments: collect all their records and sort by integer `seq` ascending, then apply sequentially: `op == \"put\"` sets `key -> value`; `op == \"del\"` deletes `key` if present.",
    "Deliverables (4 CSVs):",
    "1. `out/kv_snapshot.csv`: header `key,value` for all surviving keys sorted by `key` ascending.",
    "2. `out/seal_verdicts.csv`: header `segment_index,verdict,chain_after` — 12 rows in index order `0`..`11` (`segment_index` integer string, `verdict` = `VALID` or `INVALID`, `chain_after` = `computed_digest` of that segment).",
    "3. `out/segment_key_counts.csv`: header `segment_index,record_count,live_keys_in_segment` — 12 rows in index order `0`..`11`, where `record_count` = number of JSONL records in that segment (even if invalid, report the count!) and `live_keys_in_segment` = count of records with `op == \"put\"` in that segment if VALID else `0` (i.e. only valid segments contribute put counts).",
    "4. `out/kv_summary.csv`: header `metric,value` with 4 rows in order: `valid_segments` (integer), `invalid_segments` (integer), `final_live_keys` (integer row count of kv_snapshot.csv), `put_records_in_valid_segments` (sum of `live_keys_in_segment` column in segment_key_counts.csv).",
  ].join("\n\n"),
}, () => {
  const rng = makeRng(20261111);
  const records = [];
  for (let i = 0; i < 30000; i += 1) {
    records.push({ seq: i + 1, key: `K-${String(rngInt(rng, 1, 8000)).padStart(5, "0")}`, op: i % 13 === 0 ? "del" : "put", value: `v_${rngInt(rng, 100000, 999999)}` });
  }
  const masterKey = "osws2-seal-master-key-2026";
  const CHUNK = 2500;
  let chain = "GENESIS";
  const filesInfo = [];
  for (let c = 0; c < 12; c += 1) {
    const slice = records.slice(c * CHUNK, (c + 1) * CHUNK);
    const rollKey = hmacSha256Hex(masterKey, `ROLL:${chain}`);
    const canonical = slice.map((r) => JSON.stringify({ seq: r.seq, key: r.key, op: r.op, value: r.value })).join("\n");
    const digest = sha256Hex(`${rollKey}|${chain}|${canonical}`);
    const prevForHeader = chain;
    chain = digest;
    const headerChain = prevForHeader;
    // Build file; then tamper index 5's body byte later so header expected_sha256 mismatches.
    const shuffled = [...slice].sort(() => rng() - 0.5).map((r) => JSON.stringify(r)).join("\n") + "\n";
    const header = `OSWS2-SEAL v1\nindex=${c}\nprev_chain=${headerChain}\nexpected_sha256=${digest}\n\n`;
    filesInfo.push({ c, slice, header, shuffled, prevChain: prevForHeader, expectedHash: digest });
  }
  const setupFiles = { "config/verify_spec.json": Buffer.from(JSON.stringify({ master_key: masterKey, genesis: "GENESIS" }, null, 2) + "\n") };
  for (const f of filesInfo) {
    let text = f.header + f.shuffled;
    if (f.c === 5) {
      // Tamper one numeric digit inside bodyText.
      const parts = text.split("\n\n");
      const body = parts[1];
      const idx = body.indexOf('"value":"v_') + 11;
      parts[1] = body.slice(0, idx) + (body[idx] === "9" ? "8" : "9") + body.slice(idx + 1);
      text = parts.join("\n\n");
    }
    setupFiles[`incoming/sealed/seg_${String(f.c).padStart(2, "0")}.bin`] = Buffer.from(text, "utf8");
  }
  // Compute reference verdicts using the exact spec (not cached expectedHash).
  let curChain = "GENESIS";
  const verdicts = [];
  const counts = [];
  const validRecords = [];
  let invalidIndices = [];
  for (const f of filesInfo) {
    const rollKey = hmacSha256Hex(masterKey, `ROLL:${curChain}`);
    const computed = sha256Hex(`${rollKey}|${curChain}|${f.slice.map((r) => JSON.stringify({ seq: r.seq, key: r.key, op: r.op, value: r.value })).join("\n")}`);
    const ok = computed === f.expectedHash && f.prevChain === curChain;
    verdicts.push([String(f.c), ok ? "VALID" : "INVALID", computed]);
    const puts = f.slice.filter((r) => r.op === "put").length;
    counts.push([String(f.c), String(f.slice.length), String(ok ? puts : 0)]);
    if (ok) validRecords.push(...f.slice); else invalidIndices.push(f.c);
    curChain = computed;
  }
  const kv = new Map();
  for (const r of [...validRecords].sort((a, b) => a.seq - b.seq)) {
    if (r.op === "del") kv.delete(r.key);
    else kv.set(r.key, r.value);
  }
  const kvRows = [...kv.entries()].sort((a, b) => compareCodeUnits(a[0], b[0]));
  const validCount = verdicts.filter((v) => v[1] === "VALID").length;
  return {
    setupFiles,
    deliverables: ["out/kv_snapshot.csv", "out/seal_verdicts.csv", "out/segment_key_counts.csv", "out/kv_summary.csv"],
    expectedContents: {
      "out/kv_snapshot.csv": serializeCsv(["key", "value"], kvRows),
      "out/seal_verdicts.csv": serializeCsv(["segment_index", "verdict", "chain_after"], verdicts),
      "out/segment_key_counts.csv": serializeCsv(["segment_index", "record_count", "live_keys_in_segment"], counts),
      "out/kv_summary.csv": serializeCsv(["metric", "value"], [
        ["valid_segments", String(validCount)],
        ["invalid_segments", String(12 - validCount)],
        ["final_live_keys", String(kvRows.length)],
        ["put_records_in_valid_segments", String(counts.reduce((s, r) => s + Number(r[2]), 0))],
      ]),
    },
  };
});

// 12: Sessionization with strict 30-min gap.
export const spec12 = make({
  id: "osws2-12-sessionization-30m-gap",
  category: "event-processing",
  difficulty: "L4",
  bucket: "positive",
  tags: ["40-csv-files", "sessionization", "strict-gap-inequality", "36k-events"],
  instructionBody: [
    "Sessionize 36,000 user events from 40 CSV shards `incoming/logs/events_00.csv` .. `events_39.csv` with a strict 30-minute inactivity threshold.",
    "Global sort: by `user_id` ascending (code-unit), then integer `ts_epoch` ascending, then `event_id` ascending. Start a new session for a user on their first event or when `current.ts_epoch - previous_event.ts_epoch > 1800` (strictly > 1800; exactly 1800 continues the session). `start_ts` = first event's ts_epoch, `end_ts` = last event's ts_epoch, `event_count` = number of events in session, `span_seconds` = `end_ts - start_ts`.",
    "Assign `session_id` AFTER sorting sessions by `user_id` ascending then `start_ts` ascending: sequential `SES-0000001`, `SES-0000002`, ... (7 zero-padded digits).",
    "Deliverables (4 CSVs):",
    "1. `out/sessions.csv`: header `session_id,user_id,start_ts,end_ts,event_count,span_seconds` in that sorted session order (all numeric columns integer strings).",
    "2. `out/user_session_stats.csv`: header `user_id,session_count,total_span_seconds` — one row per `user_id` that has >= 1 session, sorted by `session_count` DESCENDING then `user_id` ascending.",
    "3. `out/long_sessions.csv`: header `session_id,user_id,span_seconds` for sessions with `span_seconds > 3600`, sorted by `span_seconds` DESCENDING then `session_id` ascending.",
    "4. `out/session_summary.csv`: header `metric,value` with 4 rows in order: `total_sessions` (int), `singleton_sessions` (sessions with event_count == 1), `long_sessions_count` (row count of long_sessions.csv), `total_span_seconds_sum` (integer sum of `span_seconds` across all sessions).",
  ].join("\n\n"),
}, () => {
  const rng = makeRng(20261212);
  const events = [];
  for (let i = 0; i < 36000; i += 1) events.push({ event_id: `E-${String(i).padStart(7, "0")}`, user_id: `USR-${String(rngInt(rng, 1, 1800)).padStart(5, "0")}`, ts_epoch: 1772400000 + rngInt(rng, 0, 86400 * 4), duration_ms: rngInt(rng, 50, 9000) });
  const sorted = [...events].sort((a, b) => compareCodeUnits(a.user_id, b.user_id) || a.ts_epoch - b.ts_epoch || compareCodeUnits(a.event_id, b.event_id));
  const sessions = [];
  let cur = null;
  for (const e of sorted) {
    if (!cur || cur.user_id !== e.user_id || e.ts_epoch - cur.last_ts > 1800) {
      cur = { user_id: e.user_id, start_ts: e.ts_epoch, last_ts: e.ts_epoch, count: 1 };
      sessions.push(cur);
    } else { cur.last_ts = e.ts_epoch; cur.count += 1; }
  }
  const orderedS = sessions.map((s, idx) => ({ ...s, sid: `SES-${String(idx + 1).padStart(7, "0")}`, span: s.last_ts - s.start_ts }));
  // Note: idx must be assigned after sorting by (user_id, start_ts) — sessions were built in sorted user/ts order so idx is already in that order.
  const userMap = new Map();
  for (const s of orderedS) {
    const u = userMap.get(s.user_id) ?? { count: 0, span: 0 };
    u.count += 1; u.span += s.span;
    userMap.set(s.user_id, u);
  }
  const userRows = [...userMap.entries()].sort((a, b) => b[1].count - a[1].count || compareCodeUnits(a[0], b[0])).map(([u, v]) => [u, String(v.count), String(v.span)]);
  const longRows = orderedS.filter((s) => s.span > 3600).sort((a, b) => b.span - a.span || compareCodeUnits(a.sid, b.sid)).map((s) => [s.sid, s.user_id, String(s.span)]);
  const setupFiles = {};
  for (let f = 0; f < 40; f += 1) {
    setupFiles[`incoming/logs/events_${String(f).padStart(2, "0")}.csv`] = Buffer.from(serializeCsv(["event_id", "user_id", "ts_epoch", "duration_ms"], sorted.filter((_, i) => i % 40 === f).map((e) => [e.event_id, e.user_id, String(e.ts_epoch), String(e.duration_ms)])), "utf8");
  }
  return {
    setupFiles,
    deliverables: ["out/sessions.csv", "out/user_session_stats.csv", "out/long_sessions.csv", "out/session_summary.csv"],
    expectedContents: {
      "out/sessions.csv": serializeCsv(["session_id", "user_id", "start_ts", "end_ts", "event_count", "span_seconds"], orderedS.map((s) => [s.sid, s.user_id, String(s.start_ts), String(s.last_ts), String(s.count), String(s.span)])),
      "out/user_session_stats.csv": serializeCsv(["user_id", "session_count", "total_span_seconds"], userRows),
      "out/long_sessions.csv": serializeCsv(["session_id", "user_id", "span_seconds"], longRows),
      "out/session_summary.csv": serializeCsv(["metric", "value"], [
        ["total_sessions", String(orderedS.length)],
        ["singleton_sessions", String(orderedS.filter((s) => s.count === 1).length)],
        ["long_sessions_count", String(longRows.length)],
        ["total_span_seconds_sum", String(orderedS.reduce((s, x) => s + x.span, 0))],
      ]),
    },
  };
});

// 13: Weighted Dijkstra with restricted intermediate nodes and negative penalties.
export const spec13 = make({
  id: "osws2-13-dijkstra-edge-restrictions",
  category: "graph-routing",
  difficulty: "L5",
  bucket: "positive",
  tags: ["dijkstra", "edge-bans", "node-capacities", "multi-od-matrix"],
  instructionBody: [
    "Compute exact shortest-path costs in a weighted directed road graph with banned edges and forbidden transit nodes per query.",
    "Input: `incoming/edges.csv` (`from_node,to_node,cost_cents`, 60,000 directed edges, multiple parallel edges possible — parallel edges are separate options with their own cost), and `config/queries.csv` (`query_id,src,dst,banned_edges,banned_transit_nodes`).",
    "Graph nodes are `N0000`..`N3999` (4,000 nodes). Edge weights `cost_cents` are positive integers (1..5000).",
    "For each query row:",
    "- `banned_edges` is a semicolon-separated list of `from_node->to_node` pairs (may be empty string for no banned edges). Ban ALL parallel edges whose `(from_node, to_node)` pair is listed. Banned edges cannot be traversed in either direction unless reverse pair is also listed.",
    "- `banned_transit_nodes` is a semicolon-separated list of node IDs that may NOT appear as an INTERMEDIATE node on the path. `src` and `dst` are allowed even if listed in `banned_transit_nodes` (only nodes strictly between `src` and `dst` are restricted).",
    "- Compute shortest path cost `d` = minimum sum of `cost_cents` from `src` to `dst` using valid edges and allowed intermediate nodes. If `src == dst`, `cost_cents` is `0`. If `dst` is unreachable from `src`, output `cost_cents` = `-1`.",
    "Deliverables (4 CSVs):",
    "1. `out/shortest_costs_0_299.csv`, 2. `out/shortest_costs_300_599.csv`, 3. `out/shortest_costs_600_899.csv` — split `config/queries.csv` by its `query_id` (`Q-000`..`Q-299`, `Q-300`..`Q-599`, `Q-600`..`Q-899`), each with header `query_id,src,dst,cost_cents` (`cost_cents` integer string, `-1` if unreachable), sorted by `query_id` ascending.",
    "4. `out/routing_summary.csv`: header `bucket,reachable_count,unreachable_count,sum_reachable_cost_cents` with 3 rows in order `0-299,300-599,600-899` summarizing the corresponding file above (`sum_reachable_cost_cents` sums ONLY positive/non-negative reachable `cost_cents`, i.e. excludes `-1` rows).",
  ].join("\n\n"),
}, () => {
  const rng = makeRng(20261313);
  const edges = [];
  const adj = new Map();
  for (let n = 0; n < 4000; n += 1) adj.set(`N${String(n).padStart(4, "0")}`, []);
  for (let i = 0; i < 60000; i += 1) {
    const from = `N${String(rngInt(rng, 0, 3999)).padStart(4, "0")}`;
    const to = `N${String(rngInt(rng, 0, 3999)).padStart(4, "0")}`;
    const cost = rngInt(rng, 1, 5000);
    edges.push({ from_node: from, to_node: to, cost_cents: cost });
    adj.get(from).push([to, cost]);
  }
  for (const list of adj.values()) list.sort((a, b) => compareCodeUnits(a[0], b[0]) || a[1] - b[1]);
  const queries = [];
  for (let q = 0; q < 900; q += 1) {
    const src = `N${String(rngInt(rng, 0, 3999)).padStart(4, "0")}`;
    const dst = `N${String(rngInt(rng, 0, 3999)).padStart(4, "0")}`;
    const banE = q % 3 === 0 ? `${adjKeysSample(rng, adj, 5)}` : "";
    const banT = q % 2 === 0 ? Array.from({ length: 4 }, () => `N${String(rngInt(rng, 0, 3999)).padStart(4, "0")}`).join(";") : "";
    queries.push({ query_id: `Q-${String(q).padStart(3, "0")}`, src, dst, banned_edges: banE, banned_transit_nodes: banT });
  }
  function adjKeysSample(rng2, adjMap, k) {
    const keys = [...adjMap.keys()];
    const out = [];
    for (let i = 0; i < k; i += 1) {
      const f = keys[rngInt(rng2, 0, keys.length - 1)];
      const list = adjMap.get(f);
      if (list.length) out.push(`${f}->${list[rngInt(rng2, 0, list.length - 1)][0]}`);
    }
    return out.join(";");
  }
  function dijkstra(q) {
    const bannedPairs = new Set(q.banned_edges ? q.banned_edges.split(";").filter(Boolean) : []);
    const bannedNodes = new Set(q.banned_transit_nodes ? q.banned_transit_nodes.split(";").filter(Boolean) : []);
    const INF = Number.POSITIVE_INFINITY;
    const dist = new Map([[q.src, 0]]);
    // Simple binary-heap priority queue.
    const heap = [[0, q.src]];
    const push = (item) => { heap.push(item); let i = heap.length - 1; while (i > 0) { const p = (i - 1) >> 1; if (heap[p][0] <= heap[i][0]) break; [heap[p], heap[i]] = [heap[i], heap[p]]; i = p; } };
    const pop = () => { const top = heap[0]; const last = heap.pop(); if (heap.length) { heap[0] = last; let i = 0; for (;;) { let l = 2 * i + 1, r = l + 1, m = i; if (l < heap.length && heap[l][0] < heap[m][0]) m = l; if (r < heap.length && heap[r][0] < heap[m][0]) m = r; if (m === i) break; [heap[m], heap[i]] = [heap[i], heap[m]]; i = m; } } return top; };
    while (heap.length) {
      const [d, u] = pop();
      if (u === q.dst) return d;
      if (d > (dist.get(u) ?? INF)) continue;
      for (const [v, w] of adj.get(u) ?? []) {
        if (bannedPairs.has(`${u}->${v}`)) continue;
        if (v !== q.dst && bannedNodes.has(v)) continue;
        const nd = d + w;
        if (nd < (dist.get(v) ?? INF)) { dist.set(v, nd); push([nd, v]); }
      }
    }
    return -1;
  }
  const computed = queries.map((q) => ({ ...q, cost: dijkstra(q) }));
  const bucketOf = (qid) => Number(qid.slice(2)) < 300 ? 0 : Number(qid.slice(2)) < 600 ? 1 : 2;
  const csvFor = (lo, hi) => serializeCsv(["query_id", "src", "dst", "cost_cents"], computed.filter((c) => { const n = Number(c.query_id.slice(2)); return n >= lo && n < hi; }).map((c) => [c.query_id, c.src, c.dst, String(c.cost)]));
  const sumRows = [[0, 299], [300, 599], [600, 899]].map(([lo, hi]) => {
    const sub = computed.filter((c) => { const n = Number(c.query_id.slice(2)); return n >= lo && n < hi; });
    const reach = sub.filter((c) => c.cost >= 0);
    return [`${lo}-${hi}`, String(reach.length), String(sub.length - reach.length), String(sumBig(reach, (c) => BigInt(c.cost)))];
  });
  return {
    setupFiles: {
      "incoming/edges.csv": Buffer.from(serializeCsv(["from_node", "to_node", "cost_cents"], edges.map((e) => [e.from_node, e.to_node, String(e.cost_cents)]))),
      "config/queries.csv": Buffer.from(serializeCsv(["query_id", "src", "dst", "banned_edges", "banned_transit_nodes"], queries.map((q) => [q.query_id, q.src, q.dst, q.banned_edges, q.banned_transit_nodes]))),
    },
    deliverables: ["out/shortest_costs_0_299.csv", "out/shortest_costs_300_599.csv", "out/shortest_costs_600_899.csv", "out/routing_summary.csv"],
    expectedContents: {
      "out/shortest_costs_0_299.csv": csvFor(0, 300),
      "out/shortest_costs_300_599.csv": csvFor(300, 600),
      "out/shortest_costs_600_899.csv": csvFor(600, 900),
      "out/routing_summary.csv": serializeCsv(["bucket", "reachable_count", "unreachable_count", "sum_reachable_cost_cents"], sumRows),
    },
  };
});

// 14: Packed binary struct decoding + CRC32 validation + byte offset filtering.
export const spec14 = make({
  id: "osws2-14-binary-telemetry-crc",
  category: "binary-parsing",
  difficulty: "L4",
  bucket: "boundary",
  tags: ["packed-struct", "little-endian", "crc32", "binary-fixtures"],
  instructionBody: [
    "Decode 40 binary telemetry frame files (`incoming/frames/frame_00.bin` .. `frame_39.bin`) with packed little-endian headers, per-record CRC32 integrity checks, and out-of-order sequence numbers.",
    "Binary format (all integers unsigned unless stated):",
    "- File header is 12 bytes: ASCII magic `BTL2` (4 bytes) + uint32le `record_count` (bytes 4..7) + uint32le `reserved` (bytes 8..11, ignored).",
    "- Immediately after the 12-byte header follow `record_count` fixed-size 24-byte records. Exact layout of the 24 bytes is:",
    "  - bytes 0..3: uint32le `seq`",
    "  - bytes 4..5: uint16le `sensor_id`",
    "  - bytes 6..7: uint16le `flags`",
    "  - bytes 8..15: int64le `value_microunits` (signed 64-bit integer!)",
    "  - bytes 16..19: uint32le `crc32` — CRC32 (IEEE polynomial `zlib.crc32`, as in Python `zlib.crc32(data) & 0xffffffff`) of bytes 0..15 of THIS record (the first 16 bytes).",
    "  - bytes 20..23: int32le `quality` (signed 32-bit integer, can be negative).",
    "  Total record size = 24 bytes (`4+2+2+8+4+4 = 24`). Frame length is `12 + record_count * 24` (ignore trailing padding bytes after the last record if any).",
    "Validation: a record is VALID iff its stored `crc32` equals `zlib.crc32` of its first 16 bytes AND `flags` has the bitmask `0x02` SET (`(flags & 2) != 0`). Records with bit 0x02 clear or wrong CRC are excluded from metric outputs (and counted as rejected).",
    "Deliverables (4 CSVs):",
    "1. `out/valid_frames_0_19.csv`, 2. `out/valid_frames_20_39.csv`: header `file,seq,sensor_id,value_units` for all VALID records in files `frame_00.bin`..`frame_19.bin` (file 1) and `frame_20.bin`..`frame_39.bin` (file 2), sorted by `file` ascending then integer `seq` ascending. `file` is bare filename e.g. `frame_00.bin`; `value_units` = `value_microunits` divided by `1,000,000` rounded half-up to integer (round half away from zero for negative values: e.g. `-1500000` microunits -> `-2`, `-1499999` -> `-1`, `1500000` -> `2`).",
    "3. `out/sensor_totals.csv`: header `sensor_id,valid_count,total_value_units` — aggregate VALID records from BOTH halves by `sensor_id`, sorted by `sensor_id` ascending (`total_value_units` = integer sum of the per-record rounded `value_units`).",
    "4. `out/frame_integrity.csv`: header `file,declared_records,valid_records,crc_bad_count,flag_rejected_count` — 40 rows sorted by `file` ascending (`frame_00.bin`..`frame_39.bin`), where `crc_bad_count` counts records failing CRC (regardless of flags) and `flag_rejected_count` counts records that PASS CRC but fail `(flags & 2) != 0` (so `valid_records + crc_bad_count + flag_rejected_count == declared_records`).",
  ].join("\n\n"),
}, () => {
  const rng = makeRng(20261414);
  const setupFiles = {};
  const frameStats = [];
  const validAll = [];
  for (let f = 0; f < 40; f += 1) {
    const count = 2500; // 100,000 records total (2.4 MB of binary)
    const header = Buffer.alloc(12);
    header.write("BTL2", 0, "ascii");
    header.writeUInt32LE(count, 4);
    header.writeUInt32LE(rngInt(rng, 0, 999), 8);
    const bufs = [header];
    let valid = 0, crcBad = 0, flagRej = 0;
    const seqs = Array.from({ length: count }, (_, i) => i + 1).sort(() => rng() - 0.5);
    for (let i = 0; i < count; i += 1) {
      const rec = Buffer.alloc(24);
      rec.writeUInt32LE(seqs[i], 0);
      rec.writeUInt16LE(1 + (i % 40), 4); // sensor_id 1..40
      let flags = rngInt(rng, 0, 7);
      rec.writeUInt16LE(flags, 6);
      const micro = BigInt(rngInt(rng, -20_000_000, 20_000_000)) * 1000n + BigInt(rngInt(rng, 0, 999));
      rec.writeBigInt64LE(micro, 8);
      // Corrupt ~6% CRCs on 1/20th of records to test crc_bad vs flag_rejected priority.
      const crc = zlibCrc32(rec.subarray(0, 16));
      rec.writeUInt32LE(i % 17 === 0 ? (crc ^ 0xffffffff) >>> 0 : crc, 16);
      rec.writeInt32LE(rngInt(rng, -50, 100), 20);
      bufs.push(rec);
      const crcOk = (i % 17 !== 0);
      if (!crcOk) crcBad += 1;
      else if ((flags & 2) === 0) flagRej += 1;
      else {
        valid += 1;
        const neg = micro < 0n;
        const abs = neg ? -micro : micro;
        const units = (neg ? -1n : 1n) * ((2n * abs + 1_000_000n) / 2_000_000n);
        validAll.push({ file: `frame_${String(f).padStart(2, "0")}.bin`, seq: seqs[i], sensor: 1 + (i % 40), units });
      }
    }
    setupFiles[`incoming/frames/frame_${String(f).padStart(2, "0")}.bin`] = Buffer.concat(bufs);
    frameStats.push({ file: `frame_${String(f).padStart(2, "0")}.bin`, count, valid, crcBad, flagRej });
  }
  function zlibCrc32(buf) {
    // CRC-32 IEEE via table.
    let crc = 0xffffffff;
    for (const b of buf) {
      crc ^= b;
      for (let k = 0; k < 8; k += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    return (crc ^ 0xffffffff) >>> 0;
  }
  const half1 = validAll.filter((v) => Number(v.file.slice(6, 8)) < 20).sort((a, b) => compareCodeUnits(a.file, b.file) || a.seq - b.seq);
  const half2 = validAll.filter((v) => Number(v.file.slice(6, 8)) >= 20).sort((a, b) => compareCodeUnits(a.file, b.file) || a.seq - b.seq);
  const sensorMap = new Map();
  for (const v of validAll) {
    const s = sensorMap.get(v.sensor) ?? { count: 0, total: 0n };
    s.count += 1; s.total += v.units;
    sensorMap.set(v.sensor, s);
  }
  const sensorRows = [...sensorMap.entries()].sort((a, b) => a[0] - b[0]).map(([id, s]) => [String(id), String(s.count), String(s.total)]);
  return {
    setupFiles,
    deliverables: ["out/valid_frames_0_19.csv", "out/valid_frames_20_39.csv", "out/sensor_totals.csv", "out/frame_integrity.csv"],
    expectedContents: {
      "out/valid_frames_0_19.csv": serializeCsv(["file", "seq", "sensor_id", "value_units"], half1.map((v) => [v.file, String(v.seq), String(v.sensor), String(v.units)])),
      "out/valid_frames_20_39.csv": serializeCsv(["file", "seq", "sensor_id", "value_units"], half2.map((v) => [v.file, String(v.seq), String(v.sensor), String(v.units)])),
      "out/sensor_totals.csv": serializeCsv(["sensor_id", "valid_count", "total_value_units"], sensorRows),
      "out/frame_integrity.csv": serializeCsv(["file", "declared_records", "valid_records", "crc_bad_count", "flag_rejected_count"], frameStats.map((s) => [s.file, String(s.count), String(s.valid), String(s.crcBad), String(s.flagRej)])),
    },
  };
});

// 15: Recursive multi-level BOM explosion with scrap rates and negative stock.
export const spec15 = make({
  id: "osws2-15-bom-explosion-scrap",
  category: "supply-chain",
  difficulty: "L5",
  bucket: "positive",
  tags: ["recursive-bom", "cycle-safe", "scrap-round-up", "multi-level-rollup"],
  instructionBody: [
    "Explode a 4-level Bill of Materials (BOM) into gross component requirements including ceil-rounded scrap percentages and shared-subassembly aggregation.",
    "Inputs: `config/parts.json` (`{\"parts\": {\"PART_ID\": {\"level\": int, \"unit_cost_cents\": int, \"in_stock\": int}, ...}}`), `config/bom.csv` (`parent,child,qty_per`), `config/orders.csv` (`order_id,product_id,order_qty`).",
    "Model: `level` of a part in `parts.json` is its depth in the BOM (`level` 1 = finished products, level 4 = raw materials). Every edge `parent -> child` in `bom.csv` goes from level L to level L+1 (verified DAG — NO cycles; a part can have multiple parents at the same level and also appear as child in several places). `qty_per` is an integer 1..12. `unit_cost_cents` is integer cents.",
    "Gross requirement explosion rules (exact integer math):",
    "- Start with demand map `{product_id: order_qty summed across all rows with that product_id}` for all products in orders (note a product's demand is ONLY its direct order_qty at level 1, never inflated by its own in_stock!).",
    "- Process levels from 1 up to 4: for each part `P` with gross demand `G` at its level, look at all BOM edges `parent == P` (`qty_per`, child `C`). For each edge compute `gross_child_need = ceil_div(G * qty_per * (100 + scrap_pct_C), 100)` where `scrap_pct_C` comes from `config/scrap.json` (`{\"scrap_pct\": {\"PART_ID\": int}}`, default 0 for parts missing from `scrap_pct`) — IMPORTANT: scrap% is the CHILD's scrap_pct, and `ceil_div(x, y) = (x + y - 1) // y` (round UP on every edge multiplication, never round down). Sum contributions to child `C` across ALL parent edges into C's gross demand at level L+1.",
    "- Explosion flows from GROSS demands (in_stock does NOT reduce what flows down to children — in_stock only affects top-level product net order quantities and level-4 raw material net procurement). Specifically:",
    "  - For level-1 products: `net_product_qty = max(0, gross_product_qty - in_stock)`.",
    "  - Explode from `gross_product_qty` (NOT net_product_qty) down levels 1->2->3->4. So intermediate parts' gross demands come from their parent GROSS demands, and level-4 raw materials have gross demand summed from all level-3 parents.",
    "  - For level-4 raw materials: `net_procurement_qty = max(0, raw_gross_demand - in_stock)` and `procurement_cost_cents = net_procurement_qty * unit_cost_cents`.",
    "Deliverables (4 CSVs):",
    "1. `out/level1_net.csv`, 2. `out/level4_procurement.csv`: level-1 file header `product_id,gross_qty,in_stock,net_qty` (all level-1 parts that have orders, sorted by `product_id` ascending); level-4 file header `part_id,gross_qty,in_stock,net_qty,cost_cents` (ALL level-4 parts in `parts.json` — even if gross is 0 — sorted by `part_id` ascending).",
    "3. `out/all_parts_gross.csv`: header `part_id,level,gross_qty` for EVERY part in `parts.json` (sorted by `part_id` ascending), where parts that received zero demand have `gross_qty` = `0`.",
    "4. `out/procurement_summary.csv`: header `metric,value` with 4 rows in order: `level1_products_with_net_demand` (count of level-1 rows with net_qty > 0), `level4_parts_with_procurement` (count of level-4 rows with net_qty > 0), `total_procurement_cost_cents` (sum of `cost_cents` in level4_procurement.csv), `total_level4_gross_qty` (sum of `gross_qty` in level4_procurement.csv).",
  ].join("\n\n"),
}, () => {
  const rng = makeRng(20261515);
  const parts = {};
  const idsByLevel = [[], [], [], []];
  for (let lvl = 1; lvl <= 4; lvl += 1) {
    const n = [40, 180, 600, 1500][lvl - 1];
    for (let i = 0; i < n; i += 1) {
      const pid = `P${lvl}-${String(i + 1).padStart(4, "0")}`;
      idsByLevel[lvl - 1].push(pid);
      parts[pid] = { level: lvl, unit_cost_cents: lvl === 4 ? rngInt(rng, 10, 900) : rngInt(rng, 500, 50000), in_stock: rngInt(rng, 0, 3000) };
    }
  }
  const scrapPct = {};
  for (const pid of idsByLevel[3]) if (rng() < 0.4) scrapPct[pid] = rngInt(rng, 1, 15);
  const bomRows = [];
  // Every non-root part (except a few orphans) gets 2-4 parents from previous level.
  for (let lvl = 2; lvl <= 4; lvl += 1) {
    const parents = idsByLevel[lvl - 2];
    const children = idsByLevel[lvl - 1];
    const edgesSet = new Set();
    for (const child of children) {
      if (child.startsWith("P4-") && Number(child.slice(3)) % 25 === 0) continue; // 4% raw parts get zero demand
      const numParents = rngInt(rng, 2, 4);
      while (edgesSetCount(child) < numParents) {
        const p = parents[rngInt(rng, 0, parents.length - 1)];
        const key = `${p}->${child}`;
        if (!edgesSet.has(key)) {
          edgesSet.add(key);
          bomRows.push([p, child, String(rngInt(rng, 1, 12))]);
        }
      }
    }
    function edgesSetCount(child) { return bomRows.filter((r) => r[1] === child).length; }
  }
  const orders = [];
  for (let i = 0; i < 2500; i += 1) {
    orders.push({ order_id: `MO-${String(i + 1).padStart(5, "0")}`, product_id: idsByLevel[0][i % 40], order_qty: String(rngInt(rng, 10, 400)) });
  }
  const ceilDiv = (a, b) => (a + b - 1n) / b;
  const gross = {};
  for (const pid of Object.keys(parts)) gross[pid] = 0n;
  for (const o of orders) gross[o.product_id] += BigInt(o.order_qty);
  const childrenOf = new Map();
  for (const [p, c, q] of bomRows) {
    if (!childrenOf.has(p)) childrenOf.set(p, []);
    childrenOf.get(p).push([c, BigInt(q)]);
  }
  for (let lvl = 1; lvl <= 3; lvl += 1) {
    for (const p of idsByLevel[lvl - 1]) {
      const G = gross[p];
      for (const [c, qty] of childrenOf.get(p) ?? []) {
        const sp = BigInt(scrapPct[c] ?? 0);
        gross[c] += ceilDiv(G * qty * (100n + sp), 100n);
      }
    }
  }
  const lvl1Rows = idsByLevel[0].filter((p) => gross[p] > 0n).sort(compareCodeUnits).map((p) => {
    const stk = BigInt(parts[p].in_stock);
    const net = gross[p] > stk ? gross[p] - stk : 0n;
    return [p, String(gross[p]), String(stk), String(net)];
  });
  const lvl4Rows = [...idsByLevel[3]].sort(compareCodeUnits).map((p) => {
    const stk = BigInt(parts[p].in_stock);
    const net = gross[p] > stk ? gross[p] - stk : 0n;
    const cost = net * BigInt(parts[p].unit_cost_cents);
    return [p, String(gross[p]), String(stk), String(net), String(cost)];
  });
  const allRows = Object.keys(parts).sort(compareCodeUnits).map((p) => [p, String(parts[p].level), String(gross[p])]);
  return {
    setupFiles: {
      "config/parts.json": Buffer.from(JSON.stringify({ parts }, null, 2) + "\n"),
      "config/scrap.json": Buffer.from(JSON.stringify({ scrap_pct: scrapPct }, null, 2) + "\n"),
      "config/bom.csv": Buffer.from(serializeCsv(["parent", "child", "qty_per"], bomRows)),
      "config/orders.csv": Buffer.from(serializeCsv(["order_id", "product_id", "order_qty"], orders.map((o) => [o.order_id, o.product_id, o.order_qty]))),
    },
    deliverables: ["out/level1_net.csv", "out/level4_procurement.csv", "out/all_parts_gross.csv", "out/procurement_summary.csv"],
    expectedContents: {
      "out/level1_net.csv": serializeCsv(["product_id", "gross_qty", "in_stock", "net_qty"], lvl1Rows),
      "out/level4_procurement.csv": serializeCsv(["part_id", "gross_qty", "in_stock", "net_qty", "cost_cents"], lvl4Rows),
      "out/all_parts_gross.csv": serializeCsv(["part_id", "level", "gross_qty"], allRows),
      "out/procurement_summary.csv": serializeCsv(["metric", "value"], [
        ["level1_products_with_net_demand", String(lvl1Rows.filter((r) => r[3] !== "0").length)],
        ["level4_parts_with_procurement", String(lvl4Rows.filter((r) => r[3] !== "0").length)],
        ["total_procurement_cost_cents", String(sumBig(lvl4Rows, (r) => BigInt(r[4])))],
        ["total_level4_gross_qty", String(sumBig(lvl4Rows, (r) => BigInt(r[1])))],
      ]),
    },
  };
});

// 16: Bank reconciliation two-sided matching with tolerance windows.
export const spec16 = make({
  id: "osws2-16-bank-recon-matching",
  category: "financial-reconciliation",
  difficulty: "L5",
  bucket: "boundary",
  tags: ["two-sided-matching", "reference-plus-amount", "greedy-one-to-one", "unmatched-settlement"],
  instructionBody: [
    "Reconcile 25,000 general-ledger cash entries (`incoming/gl_entries.csv`) against 24,500 bank statement lines (`incoming/bank_lines.csv`) using strict two-sided one-to-one matching.",
    "Inputs: `gl_entries.csv` (`entry_id,book_date,amount_cents,reference`, 25,000 rows, signed integer `amount_cents` — positive = receipt, negative = disbursement) and `bank_lines.csv` (`bank_id,value_date,amount_cents,reference`, 24,500 rows, signed integer `amount_cents`). `reference` may contain trailing whitespace or lowercase suffixes like ` ref` — normalize `reference` by `.trim().upper()` before comparing.",
    "Matching algorithm (deterministic, one-to-one — a ledger entry can match at most ONE bank line and vice versa):",
    "- Two records match iff: (a) their normalized `reference` strings are EQUAL AND NON-EMPTY (`reference != \"\"`), (b) `amount_cents` are EQUAL, AND (c) `abs(value_date_epoch_days - book_date_epoch_days) <= 3` where `epoch_days` is the integer number of days since 1970-01-01 (UTC date only, `YYYY-MM-DD`).",
    "- Assign matches in PASSES in this exact order (never reassign once matched):",
    "  - Pass 1 (exact date match, `date_diff == 0`): collect all candidate pairs `(entry_id, bank_id)` satisfying exact date equality and matching criteria; sort candidates by `entry_id` ASCENDING then `bank_id` ASCENDING; iterate and match pair only if BOTH entry and bank are still unmatched.",
    "  - Pass 2 (`abs(date_diff) <= 1` — includes Pass-1 date_diff=0 already taken care of, only remaining unmatched candidates can match): collect all candidate pairs among STILL-UNMATCHED entries and STILL-UNMATCHED banks satisfying criteria with `abs(value_date_epoch_days - book_date_epoch_days) <= 1`; sort by `entry_id` ASC then `bank_id` ASC; greedily match pairs where both remain unmatched.",
    "  - Pass 3 (`abs(date_diff) <= 3`): same over still-unmatched records with `abs(date_diff) <= 3`.",
    "- Note on `epoch_days`: `Math.floor(Date.parse(dateStr + 'T00:00:00Z') / 86400000)` or Python `(datetime.date.fromisoformat(s) - datetime.date(1970,1,1)).days`.",
    "Deliverables (4 CSVs):",
    "1. `out/matched_pairs.csv`: header `entry_id,bank_id,book_date,value_date,amount_cents` for all matched pairs, sorted by `entry_id` ascending.",
    "2. `out/unmatched_gl.csv`: header `entry_id,book_date,amount_cents,reference` (original raw `reference` string from input, NOT normalized!) for unmatched ledger entries, sorted by `entry_id` ascending.",
    "3. `out/unmatched_bank.csv`: header `bank_id,value_date,amount_cents,reference` (raw `reference`) for unmatched bank lines, sorted by `bank_id` ascending.",
    "4. `out/reconciliation_summary.csv`: header `metric,value` with 5 rows in order: `matched_count` (row count of matched_pairs.csv), `unmatched_gl_count` (row count of unmatched_gl.csv), `unmatched_bank_count` (row count of unmatched_bank.csv), `net_unmatched_gl_cents` (sum of `amount_cents` in unmatched_gl.csv as signed integer string), `sum_matched_cents` (sum of `amount_cents` in matched_pairs.csv as integer string).",
  ].join("\n\n"),
}, () => {
  const rng = makeRng(20261616);
  const gl = [];
  const bank = [];
  const daysSince = (s) => Math.floor(Date.parse(`${s}T00:00:00Z`) / 86400000);
  const dayStr = (offset) => new Date((1750000000 + offset * 86400) * 1000).toISOString().slice(0, 10); // dates ~2025-06
  for (let i = 0; i < 25000; i += 1) {
    const dayOffset = rngInt(rng, 0, 120);
    gl.push({ entry_id: `GL-${String(i + 1).padStart(6, "0")}`, book_date: dayStr(dayOffset), dayNum: 0, amount_cents: String((i % 7 === 0 ? -1 : 1) * rngInt(rng, 100, 500000)), reference: i % 19 === 0 ? "" : `  REF-${String(10000 + i)} ` });
  }
  for (const g of gl) g.dayNum = daysSince(g.book_date);
  // Generate bank lines: 65% matched-clone with date shifts of -5..+5 and case/whitespace variations, 35% unique bank items.
  for (let i = 0; i < 24500; i += 1) {
    let item;
    if (i < 16000) {
      const g = gl[(i * 37) % 25000];
      const shiftedDay = g.dayNum + rngInt(rng, -5, 5);
      item = { bank_id: `BK-${String(i + 1).padStart(6, "0")}`, value_date: new Date(Date.UTC(1970, 0, 1) + shiftedDay * 86400000).toISOString().slice(0, 10), dayNum: shiftedDay, amount_cents: g.amount_cents, reference: g.reference.trim().toLowerCase() + (i % 5 === 0 ? " " : "") };
    } else {
      const d = dayStr(rngInt(rng, 0, 120));
      item = { bank_id: `BK-${String(i + 1).padStart(6, "0")}`, value_date: d, dayNum: daysSince(d), amount_cents: String((i % 3 === 0 ? -1 : 1) * rngInt(rng, 100, 500000)), reference: i % 23 === 0 ? "" : `BANK-ONLY-${i}` };
    }
    bank.push(item);
  }
  const glN = new Map(gl.map((g) => [g.entry_id, g.reference.trim().toUpperCase()]));
  const bankN = new Map(bank.map((b) => [b.bank_id, b.reference.trim().toUpperCase()]));
  const matchedGl = new Set();
  const matchedBank = new Set();
  const pairs = [];
  const bankByKey = new Map();
  for (const b of bank) {
    const key = `${bankN.get(b.bank_id)}|${b.amount_cents}`;
    if (!bankByKey.has(key)) bankByKey.set(key, []);
    bankByKey.get(key).push(b);
  }
  for (const tol of [0, 1, 3]) {
    const candidates = [];
    for (const g of gl) {
      if (matchedGl.has(g.entry_id)) continue;
      const gn = glN.get(g.entry_id);
      if (gn === "") continue;
      const bucket = bankByKey.get(`${gn}|${g.amount_cents}`) ?? [];
      for (const b of bucket) {
        if (matchedBank.has(b.bank_id)) continue;
        const diff = Math.abs(b.dayNum - g.dayNum);
        if (diff <= tol) candidates.push([g.entry_id, b.bank_id, g, b]);
      }
    }
    candidates.sort((a, b) => compareCodeUnits(a[0], b[0]) || compareCodeUnits(a[1], b[1]));
    for (const [eid, bid, g, b] of candidates) {
      if (matchedGl.has(eid) || matchedBank.has(bid)) continue;
      matchedGl.add(eid); matchedBank.add(bid);
      pairs.push([eid, bid, g.book_date, b.value_date, g.amount_cents]);
    }
  }
  pairs.sort((a, b) => compareCodeUnits(a[0], b[0]));
  const unGl = gl.filter((g) => !matchedGl.has(g.entry_id)).sort((a, b) => compareCodeUnits(a.entry_id, b.entry_id)).map((g) => [g.entry_id, g.book_date, g.amount_cents, g.reference]);
  const unBank = bank.filter((b) => !matchedBank.has(b.bank_id)).sort((a, b) => compareCodeUnits(a.bank_id, b.bank_id)).map((b) => [b.bank_id, b.value_date, b.amount_cents, b.reference]);
  const netUnGl = sumBig(unGl, (r) => BigInt(r[2]));
  const sumMatched = sumBig(pairs, (r) => BigInt(r[4]));
  return {
    setupFiles: {
      "incoming/gl_entries.csv": Buffer.from(serializeCsv(["entry_id", "book_date", "amount_cents", "reference"], gl.map((g) => [g.entry_id, g.book_date, g.amount_cents, g.reference])), "utf8"),
      "incoming/bank_lines.csv": Buffer.from(serializeCsv(["bank_id", "value_date", "amount_cents", "reference"], bank.map((b) => [b.bank_id, b.value_date, b.amount_cents, b.reference])), "utf8"),
    },
    deliverables: ["out/matched_pairs.csv", "out/unmatched_gl.csv", "out/unmatched_bank.csv", "out/reconciliation_summary.csv"],
    expectedContents: {
      "out/matched_pairs.csv": serializeCsv(["entry_id", "bank_id", "book_date", "value_date", "amount_cents"], pairs),
      "out/unmatched_gl.csv": serializeCsv(["entry_id", "book_date", "amount_cents", "reference"], unGl),
      "out/unmatched_bank.csv": serializeCsv(["bank_id", "value_date", "amount_cents", "reference"], unBank),
      "out/reconciliation_summary.csv": serializeCsv(["metric", "value"], [
        ["matched_count", String(pairs.length)],
        ["unmatched_gl_count", String(unGl.length)],
        ["unmatched_bank_count", String(unBank.length)],
        ["net_unmatched_gl_cents", String(netUnGl)],
        ["sum_matched_cents", String(sumMatched)],
      ]),
    },
  };
});

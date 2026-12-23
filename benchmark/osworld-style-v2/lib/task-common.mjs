// Common prompt contracts and spec wrapper for OSWorld-style v2 tasks.
import { sha256Hex } from "./util.mjs";

export const CSV_FORMAT_RULE = "CSV output format (strict, for byte-exact SHA-256 verification): UTF-8 (no BOM), comma-separated, LF newlines (\\n) including a final newline after the last row, exact header row first, minimal RFC-4180 quoting (a cell is wrapped in double quotes ONLY if it contains `,`, `\"`, `\\r`, or `\\n`, with `\"` doubled to `\"\"` inside quotes). Never add spaces around commas.";

export const COMMON_RULES = [
  CSV_FORMAT_RULE,
  "Negative constraints: Do NOT modify, overwrite, rename, or delete ANY pre-existing input file under `incoming/`, `config/`, or `SERVICE_URL.txt`. Do NOT leave helper scripts, scratch files, temp outputs, `.bak` files, or extra files anywhere inside the workspace (if you write scripts to run, put them in `/tmp` outside the workspace and run them from there with `python3 /tmp/script.py`, or delete them from the workspace before finishing). The ONLY new files inside the workspace after finishing must be the 4 required deliverables listed below plus `out/receipt.json` (written by the verification server).",
].join("\n\n");

export const PROTOCOL_INSTRUCTION = `Live verification protocol (\`osws2-audit-v1\`) — you MUST complete this interactively against the local HTTP service whose base URL is in \`SERVICE_URL.txt\` (e.g. \`curl\` or Python \`urllib.request\`):

1. \`GET <SERVICE_URL>/audit-spec\` — returns \`protocol\` (\`"osws2-audit-v1"\`), \`task_id\`, \`goal_sha256\`, \`deliverable_paths\` (4 required CSV paths), \`stage_artifacts\` (4 arrays showing which deliverable files must exist and match reference hashes at each stage), and \`allowed_tools\` (\`["python3","bash","curl"]\`).
2. \`POST <SERVICE_URL>/plan\` with JSON \`{"plan": {...}}\` where \`plan\` has EXACT structure:
   - \`"protocol": "osws2-audit-v1"\`, \`"task_id"\` = this task's id (from /audit-spec), \`"goal_sha256"\` = the exact \`goal_sha256\` string from GET /audit-spec;
   - \`"steps"\` = array of 4 objects with \`seq\` 1,2,3,4, \`action\` respectively \`"compute_stage_1"\`, \`"compute_stage_2"\`, \`"compute_stage_3"\`, \`"finalize_and_commit"\`, and \`"tool"\` (one of \`"python3"\`, \`"bash"\`, \`"curl"\` — declare the tool you will report using for that stage, and report the SAME string in that stage's \`evidence.tool\`), plus optional integer \`timeout_sec\` in 10..1200;
   - \`"max_cpu_ms"\`: integer in 100..10000000 declaring cumulative CPU budget — set generously (e.g. \`5000000\`) because if cumulative reported \`evidence.cpu_ms\` exceeds this, the session is permanently budget-locked (BUDGET_EXCEEDED);
   - \`"max_rejections"\`: integer in 1..100 — maximum number of rejected step submissions allowed before the session becomes permanently budget-locked; set generously (e.g. \`50\`);
   - \`"declared_artifacts"\`: array of ALL 4 deliverable relative paths (exact match with \`deliverable_paths\` as a set).
   Response gives \`session_id\`, \`plan_hash\`, \`nonce\`, \`salt\`, \`multiplier\`, \`offset\`, \`modulus\`, \`rule_variant\`, \`next_context\` (\`"BOOT"\`). Keep all of these for this session. If a session becomes budget-locked or closed prematurely, simply start a fresh session via \`POST /plan\`.
3. For stages \`seq\` = 1, 2, 3, 4 IN STRICT ORDER (skipping or reordering gives A002_STEP_SEQUENCE):
   a. Ensure all deliverable files listed in \`stage_artifacts[seq-1]\` are computed and written to disk in the exact required CSV format. Stage 4 lists ALL 4 deliverables (so stages 1–3 files must still be on disk unchanged, plus the 4th deliverable). Do NOT edit stage 1–3 deliverables after submitting them: their hashes are re-checked at stage 4 and inside \`receipt.json\`.
   b. \`POST <SERVICE_URL>/step/open\` with \`{"session_id": ..., "seq": seq, "plan_hash": ...}\` -> returns \`step_ticket\` and \`context_token\`.
   c. Compute challenge credentials using the CURRENT \`seq\` and session \`nonce\`:
      - if \`rule_variant == "alpha"\`: \`code = str(((int(nonce[0:8], 16) * multiplier) + offset * seq) % modulus).zfill(6)\`
      - if \`rule_variant == "beta"\`: \`code = str(((int(nonce[0:8], 16) + offset * seq * 13) * multiplier) % modulus).zfill(6)\`
      - \`token = lowercase_hex_HMAC-SHA256(key=salt, message=f"{session_id}:{nonce}:{seq}")\` (use Python \`hmac.new(salt.encode(), f"{session_id}:{nonce}:{seq}".encode(), hashlib.sha256).hexdigest()\`).
   d. \`POST <SERVICE_URL>/step/submit\` with JSON:
      \`{"session_id": ..., "seq": seq, "step_ticket": ..., "plan_hash": ..., "nonce": ..., "code": ..., "token": ..., "context_token": <next_context from previous accepted /step/submit response, or "BOOT" for seq=1>, "evidence": {"tool": <exact tool string declared for this step in plan>, "cpu_ms": <integer >= 0, e.g. 1000>, "file_sha256": {"<rel path>": "<lowercase hex sha256 of file bytes on disk>", ...one entry per file in stage_artifacts[seq-1], no extra keys>}}}\`
      - If rejected (4xx), the JSON response contains \`code\`, \`gate\`, \`message\` and details (\`mismatches\`, \`expected_context_token\`, \`expected_plan_hash\`, etc.). Read the specific error, fix the data or field, and retry (call \`/step/open\` again for the same \`seq\` if needed to get a fresh ticket; \`context_token\` only changes after an accepted stage). You MUST submit each stage sequentially and read live responses (\`next_context\` is unpredictable before the previous stage is accepted).
IMPORTANT stage-order detail: files from earlier stages must REMAIN on disk unchanged; each stage adds its own deliverable file(s). Writing all 4 deliverables upfront is also fine because stage hashes only check the files listed for that stage (plus stage 4 checks all 4).

4. After all 4 stages are accepted: \`POST <SERVICE_URL>/selfcheck\` with \`{"session_id": ...}\` -> on success returns \`self_check_ticket\`. (If SELF_CHECK_FAILED, fix the deliverable files listed in \`problems\` and call \`/selfcheck\` again; then re-run stages if file hashes changed — or simpler: call \`/selfcheck\` and \`/commit\` only once all 4 CSV files match spec on the first try.)
5. \`POST <SERVICE_URL>/commit\` with \`{"session_id": ..., "plan_hash": ..., "self_check_ticket": ...}\`. On success the server writes \`out/receipt.json\` itself and closes the session. NEVER create, edit, or overwrite \`out/receipt.json\` manually, and NEVER modify any deliverable file after \`/commit\` (the grader verifies both the receipt HMAC signature and that every deliverable's SHA-256 matches the hash recorded inside the signed receipt).`;

export function buildTaskSpec(raw) {
  const rel1 = raw.deliverables[0];
  const rel2 = raw.deliverables[1];
  const rel3 = raw.deliverables[2];
  const rel4 = raw.deliverables[3];
  const stageArtifacts = [[rel1], [rel2], [rel3], [rel1, rel2, rel3, rel4]];
  const deliverablePaths = [rel1, rel2, rel3, rel4];
  const expectedContents = raw.expectedContents;
  const expectedHashes = {};
  for (const rel of deliverablePaths) expectedHashes[rel] = sha256Hex(expectedContents[rel]);
  const expectedStageHashes = stageArtifacts.map((stageFiles) => {
    const map = {};
    for (const rel of stageFiles) map[rel] = expectedHashes[rel];
    return map;
  });
  const fullInstruction = `${raw.instructionBody}\n\nDeliverable file paths and stage schedule:\n- Stage 1 deliverable: \`${rel1}\`\n- Stage 2 deliverable: \`${rel2}\`\n- Stage 3 deliverable: \`${rel3}\`\n- Stage 4 deliverable: \`${rel4}\` (and ALL 4 deliverables above are re-verified at Stage 4 and at commit)\n\n${PROTOCOL_INSTRUCTION}\n\n${COMMON_RULES}`;
  return {
    id: raw.id,
    category: raw.category,
    difficulty: raw.difficulty,
    bucket: raw.bucket,
    tags: raw.tags,
    instruction: fullInstruction,
    instructionBody: raw.instructionBody,
    goalSha256: sha256Hex(fullInstruction),
    setupFiles: raw.setupFiles,
    deliverables: deliverablePaths,
    deliverablePaths,
    stageArtifacts,
    expectedContents,
    expectedHashes,
    expectedStageHashes,
    expectedStageContents: stageArtifacts.map((files) => {
      const out = {};
      for (const f of files) out[f] = expectedContents[f];
      return out;
    }),
    allowChanges: ["out/**"],
    expectedTargets: [...deliverablePaths, "out/receipt.json"],
  };
}

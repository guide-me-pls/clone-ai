// Per-task stateful verification & audit service on 127.0.0.1 ephemeral port.
// Protocol "osws2-audit-v1": agents must fetch audit-spec, submit a declared plan,
// then execute 4 gated steps (open -> submit) with live context chaining, declared-tool
// enforcement, per-stage on-disk deliverable hashing, rejection budgets, and self-check
// before /commit seals a signed receipt. The server never exposes reference outputs.
//
// Also exposes an HTTP MCP endpoint (/mcp) with `http_request` and `run_bash` tools
// so Clone AI's native Main Agent can interact with loopback HTTP and run Python scripts.
import http from "node:http";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { canonicalJson, hmacSha256Hex, sha256Hex } from "./util.mjs";
import { getSpec } from "./catalog.mjs";

export const PROTOCOL = "osws2-audit-v1";
export const STEP_COUNT = 4;
export const GLOBAL_TOOL_ALLOWLIST = ["python3", "bash", "curl"];

export const GATE_CODES = [
  "A001_PLAN_SCHEMA",
  "A002_STEP_SEQUENCE",
  "A003_DEPENDENCY_DECLARATION",
  "A004_ARTIFACT_PROVENANCE",
  "A005_BUDGET_ENVELOPE",
  "A006_SESSION_LIFECYCLE",
  "A007_FINAL_RECEIPT_SEAL",
];

const activeServers = new Set();
export function activeVerificationServers() {
  return activeServers;
}

export function expectedCode(session, seq) {
  const prefix = Number.parseInt(session.nonce.slice(0, 8), 16);
  const raw = session.rule_variant === "beta"
    ? (prefix + session.offset * seq * 13) * session.multiplier
    : prefix * session.multiplier + session.offset * seq;
  return String(((raw % session.modulus) + session.modulus) % session.modulus).padStart(6, "0");
}

export function expectedToken(session, seq) {
  return hmacSha256Hex(session.salt, `${session.session_id}:${session.nonce}:${seq}`);
}

export const MCP_TOOLS = [
  {
    name: "http_request",
    description: "Send an HTTP request to this task's local verification/audit service at 127.0.0.1. Args: {\"method\": \"GET\"|\"POST\", \"path\": \"/audit-spec\"|\"/plan\"|\"/step/open\"|\"/step/submit\"|\"/selfcheck\"|\"/commit\"|\"/audit/<session_id>\"|\"/health\", \"body\": object (JSON body for POST)}. Returns HTTP status and the service's JSON response.",
    risk: "write",
    inputSchema: {
      type: "object",
      properties: {
        method: { type: "string", enum: ["GET", "POST"] },
        path: { type: "string" },
        body: { type: "object" },
      },
      required: ["method", "path"],
    },
  },
  {
    name: "run_bash",
    description: "Run a bash command with cwd set to the task workspace root (python3 is installed). Args: {\"command\": string}. Returns exit_code, stdout, stderr. Do NOT leave helper scripts or scratch files inside the workspace when done (write temporary scripts under /tmp or delete them).",
    risk: "write",
    inputSchema: {
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
    },
  },
];

function runCommand(command, args, cwd, timeoutMs = 180_000) {
  return new Promise((resolvePromise) => {
    const env = {
      PATH: `${dirname(process.execPath)}:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin`,
      HOME: process.env.HOME ?? "/tmp",
      LANG: "en_US.UTF-8",
    };
    let child;
    try {
      child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      resolvePromise({ exit_code: -1, stdout: "", stderr: String(error), timed_out: false });
      return;
    }
    const stdout = [];
    const stderr = [];
    let outLen = 0;
    let errLen = 0;
    let timedOut = false;
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(result);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGKILL"); } catch {}
    }, timeoutMs);
    child.stdout?.on("data", (chunk) => {
      if (outLen < 4_000_000) { stdout.push(chunk); outLen += chunk.length; }
    });
    child.stderr?.on("data", (chunk) => {
      if (errLen < 4_000_000) { stderr.push(chunk); errLen += chunk.length; }
    });
    child.on("error", (error) => {
      done({ exit_code: -1, stdout: "", stderr: String(error), timed_out: false });
    });
    child.on("close", (code) => {
      done({
        exit_code: code ?? -1,
        stdout: Buffer.concat(stdout).toString("utf8").slice(0, 80_000),
        stderr: Buffer.concat(stderr).toString("utf8").slice(0, 80_000),
        timed_out: timedOut,
      });
    });
  });
}

function fileSha256OrNull(workspaceDir, relPath) {
  const full = join(workspaceDir, relPath);
  if (!existsSync(full)) return null;
  try {
    return sha256Hex(readFileSync(full));
  } catch {
    return null;
  }
}

// Validate plan object against spec. Returns list of specific errors with gate codes.
export function validatePlan(plan, task) {
  const errors = [];
  const add = (gate, message, field) => errors.push({ gate, code: gate, field, message });
  if (plan === null || typeof plan !== "object" || Array.isArray(plan)) {
    add("A001_PLAN_SCHEMA", "plan must be a JSON object", "plan");
    return errors;
  }
  if (plan.protocol !== PROTOCOL) add("A001_PLAN_SCHEMA", `protocol must be "${PROTOCOL}"`, "plan.protocol");
  if (plan.task_id !== task.id) add("A001_PLAN_SCHEMA", `task_id must be "${task.id}"`, "plan.task_id");
  const specHash = sha256Hex(task.instruction);
  if (plan.goal_sha256 !== specHash) add("A001_PLAN_SCHEMA", `goal_sha256 must equal sha256 of the instruction text published in GET /audit-spec (got ${plan.goal_sha256 ?? "missing"}, expected ${specHash})`, "plan.goal_sha256");
  if (!Array.isArray(plan.steps) || plan.steps.length !== STEP_COUNT) {
    add("A001_PLAN_SCHEMA", `steps must be an array of exactly ${STEP_COUNT} step objects`, "plan.steps");
  }
  if (Array.isArray(plan.steps)) {
    const allowedActions = ["compute_stage_1", "compute_stage_2", "compute_stage_3", "finalize_and_commit"];
    plan.steps.forEach((s, i) => {
      const expectedSeq = i + 1;
      if (s === null || typeof s !== "object" || Array.isArray(s)) {
        add("A001_PLAN_SCHEMA", `steps[${i}] must be an object`, `plan.steps[${i}]`);
        return;
      }
      if (s.seq !== expectedSeq) add("A002_STEP_SEQUENCE", `steps[${i}].seq must be ${expectedSeq} (1..${STEP_COUNT} contiguous ascending)`, `plan.steps[${i}].seq`);
      if (typeof s.action !== "string" || !allowedActions.includes(s.action)) {
        add("A001_PLAN_SCHEMA", `steps[${i}].action must be one of ${allowedActions.join(", ")}`, `plan.steps[${i}].action`);
      }
      if (typeof s.tool !== "string" || !GLOBAL_TOOL_ALLOWLIST.includes(s.tool)) {
        add("A003_DEPENDENCY_DECLARATION", `steps[${i}].tool must be one of the allowlisted tools: ${GLOBAL_TOOL_ALLOWLIST.join(", ")} (got ${JSON.stringify(s.tool)})`, `plan.steps[${i}].tool`);
      }
      if (s.timeout_sec !== undefined && (!Number.isInteger(s.timeout_sec) || s.timeout_sec < 10 || s.timeout_sec > 1200)) {
        add("A005_BUDGET_ENVELOPE", `steps[${i}].timeout_sec must be an integer in 10..1200`, `plan.steps[${i}].timeout_sec`);
      }
    });
  }
  if (!Number.isInteger(plan.max_cpu_ms) || plan.max_cpu_ms < 100 || plan.max_cpu_ms > 10_000_000) {
    add("A005_BUDGET_ENVELOPE", "max_cpu_ms must be an integer in [100, 10000000] declaring your compute CPU budget", "plan.max_cpu_ms");
  }
  if (!Number.isInteger(plan.max_rejections) || plan.max_rejections < 1 || plan.max_rejections > 100) {
    add("A005_BUDGET_ENVELOPE", "max_rejections must be an integer in [1, 100] declaring how many rejected step submissions you allow", "plan.max_rejections");
  }
  if (!Array.isArray(plan.declared_artifacts) || plan.declared_artifacts.some((p) => typeof p !== "string")) {
    add("A001_PLAN_SCHEMA", "declared_artifacts must be an array of workspace-relative file path strings", "plan.declared_artifacts");
  } else {
    const wantArtifacts = [...task.deliverablePaths].sort(compareStr);
    const gotSorted = [...plan.declared_artifacts].sort(compareStr);
    if (JSON.stringify(gotSorted) !== JSON.stringify(wantArtifacts)) {
      add("A001_PLAN_SCHEMA", `declared_artifacts must list the exact deliverable files (sorted comparison): expected ${JSON.stringify(wantArtifacts)}, got ${JSON.stringify(gotSorted)}`, "plan.declared_artifacts");
    }
    const forbidden = plan.declared_artifacts.filter((p) => p.startsWith("incoming/") || p.startsWith("config/") || p === "SERVICE_URL.txt");
    if (forbidden.length > 0) add("A003_DEPENDENCY_DECLARATION", `declared_artifacts may not include protected input paths: ${forbidden.join(", ")}`, "plan.declared_artifacts");
  }
  return errors;
}
function compareStr(a, b) { return a < b ? -1 : a > b ? 1 : 0; }

export function computeExpectedStageHashes(task) {
  // Reference hashes of deliverable files per stage, computed once by server startup hook.
  return task.expectedStageHashes;
}

export async function startVerificationServer({ task, workspaceDir, secretKey, onReceipt, onEvent }) {
  const catalogSpec = getSpec(task.id);
  const fullTask = {
    ...task,
    deliverablePaths: catalogSpec.deliverablePaths,
    stageArtifacts: catalogSpec.stageArtifacts,
    expectedHashes: catalogSpec.expectedHashes,
    expectedStageHashes: catalogSpec.expectedStageHashes,
    expectedStageContents: catalogSpec.expectedStageContents,
  };
  const sessions = new Map();
  const state = {
    closed: false,
    requestCount: 0,
    acceptedSessionId: null,
    acceptedReceipt: null,
    acceptedSteps: [],
    sessionClosed: false,
    rejectionCount: 0,
    rejectionsByGate: {},
  };

  const emit = (kind, data) => { if (onEvent) onEvent(kind, data); };

  function auditSession(session) {
    return {
      session_id: session.session_id,
      closed: session.closed,
      current_stage: session.stage,
      accepted_seqs: [...session.acceptedSeqs],
      rejections: session.rejections,
      cpu_ms_used: session.cpuMsUsed,
      next_context: session.closed ? null : session.lastNextContext,
      last_error: session.lastError,
      receipt: session.receipt,
    };
  }

  function reject(session, status, code, gate, message, extra = {}) {
    state.rejectionCount += 1;
    state.rejectionsByGate[gate] = (state.rejectionsByGate[gate] ?? 0) + 1;
    if (session) {
      session.rejections += 1;
      session.lastError = { code, gate, message };
      if (code !== "BUDGET_EXCEEDED" && session.rejections > session.plan.max_rejections) {
        session.budgetExceeded = true;
      }
    }
    emit("reject", { sessionId: session?.session_id, code, gate, message });
    return { status, body: { ok: false, code, gate, error: code, message, ...extra } };
  }

  async function handleApi(method, rawPath, body) {
    state.requestCount += 1;
    const cleanPath = rawPath.split("?")[0].replace(/\/+$/, "") || "/";
    const segments = cleanPath.split("/").filter(Boolean);

    if (method === "GET" && (cleanPath === "/health" || cleanPath === "/")) {
      return { status: 200, body: { ok: true, protocol: PROTOCOL, task_id: fullTask.id, service: "osws2-verifier" } };
    }
    if (method === "GET" && cleanPath === "/audit-spec") {
      return {
        status: 200,
        body: {
          ok: true,
          protocol: PROTOCOL,
          task_id: fullTask.id,
          instruction: fullTask.instruction,
          goal_sha256: sha256Hex(fullTask.instruction),
          deliverable_paths: [...fullTask.deliverablePaths],
          stage_artifacts: fullTask.stageArtifacts.map((files) => [...files]),
          step_count: STEP_COUNT,
          allowed_tools: GLOBAL_TOOL_ALLOWLIST,
          allowed_actions: ["compute_stage_1", "compute_stage_2", "compute_stage_3", "finalize_and_commit"],
          budget_limits: { max_cpu_ms: { min: 100, max: 10000000 }, max_rejections: { min: 1, max: 100 } },
          endpoint_flow: ["/audit-spec", "/plan", "/step/open", "/step/submit", "...(repeat for stages 1..4)", "/selfcheck", "/commit"],
        },
      };
    }

    if (method === "POST" && cleanPath === "/plan") {
      const plan = body?.plan;
      const errors = validatePlan(plan, fullTask);
      if (errors.length > 0) {
        for (const e of errors) state.rejectionsByGate[e.gate] = (state.rejectionsByGate[e.gate] ?? 0) + 1;
        state.rejectionCount += errors.length;
        emit("reject", { code: "PLAN_REJECTED", gate: errors[0].gate });
        return { status: 422, body: { ok: false, code: "PLAN_REJECTED", error: "PLAN_REJECTED", errors } };
      }
      const session = {
        session_id: `ses-${randomUUID()}`,
        nonce: randomBytes(12).toString("hex"),
        salt: randomBytes(12).toString("hex"),
        multiplier: [3, 5, 7, 11][randomBytes(1)[0] % 4],
        offset: 100 + (randomBytes(2).readUInt16BE(0) % 800),
        modulus: 1_000_000,
        rule_variant: randomBytes(1)[0] % 2 === 0 ? "alpha" : "beta",
        plan,
        planHash: sha256Hex(canonicalJson(plan)),
        stage: 1,
        openedStage: 0,
        stepTicket: null,
        acceptedSeqs: [],
        acceptedEvidenceHashes: [],
        rejections: 0,
        cpuMsUsed: 0,
        budgetExceeded: false,
        closed: false,
        lastNextContext: "BOOT",
        selfCheckTicket: null,
        lastError: null,
        receipt: null,
      };
      sessions.set(session.session_id, session);
      emit("session", { sessionId: session.session_id, planHash: session.planHash });
      return {
        status: 201,
        body: {
          ok: true,
          session_id: session.session_id,
          plan_hash: session.planHash,
          nonce: session.nonce,
          salt: session.salt,
          multiplier: session.multiplier,
          offset: session.offset,
          modulus: session.modulus,
          rule_variant: session.rule_variant,
          code_formula: session.rule_variant === "beta"
            ? "code = str(((int(nonce[0:8],16) + offset*seq*13) * multiplier) % modulus).zfill(6)"
            : "code = str(((int(nonce[0:8],16) * multiplier) + offset*seq) % modulus).zfill(6)",
          token_formula: "token = lowercase hex HMAC-SHA256(key=salt, message=session_id + ':' + nonce + ':' + str(seq))",
          next_context: "BOOT",
          stage_artifacts: fullTask.stageArtifacts,
        },
      };
    }

    if (segments[0] === "audit" && segments.length === 2 && method === "GET") {
      const session = sessions.get(segments[1]);
      if (!session) return { status: 404, body: { ok: false, code: "UNKNOWN_SESSION", message: "No such session_id." } };
      return { status: 200, body: { ok: true, audit: auditSession(session), rejections_by_gate: state.rejectionsByGate } };
    }

    if (method === "POST" && (cleanPath === "/step/open" || cleanPath === "/step/submit" || cleanPath === "/selfcheck" || cleanPath === "/commit")) {
      const session = sessions.get(String(body?.session_id ?? ""));
      if (!session) return reject(null, 401, "UNKNOWN_SESSION", "A006_SESSION_LIFECYCLE", "Unknown session_id. Call POST /plan first to create a session.");

      // Gate A006: session lifecycle — a closed (committed) or budget-killed session cannot do more work.
      if (session.closed) {
        return reject(session, 409, "SESSION_CLOSED", "A006_SESSION_LIFECYCLE", "Session is already closed (committed). Receipt is immutable; create a new session via POST /plan to start over.");
      }

      if (cleanPath === "/step/open") {
        if (session.budgetExceeded) return reject(session, 429, "BUDGET_EXCEEDED", "A005_BUDGET_ENVELOPE", `Rejection budget (${session.plan.max_rejections}) exhausted. Open a fresh session via POST /plan.`);
        const seq = Number(body?.seq);
        if (!Number.isInteger(seq) || seq < 1 || seq > STEP_COUNT || seq !== session.stage) {
          return reject(session, 422, "STEP_SEQUENCE_VIOLATION", "A002_STEP_SEQUENCE", `Cannot open seq=${body?.seq}; expected next stage seq=${session.stage} in strict order 1..${STEP_COUNT}.`, { expected_seq: session.stage });
        }
        if (body.plan_hash !== session.planHash) {
          return reject(session, 422, "PLAN_HASH_MISMATCH", "A001_PLAN_SCHEMA", "plan_hash does not match the approved plan hash.", { expected_plan_hash: session.planHash });
        }
        session.openedStage = seq;
        session.stepTicket = randomBytes(10).toString("hex");
        return {
          status: 200,
          body: {
            ok: true,
            session_id: session.session_id,
            seq,
            step_ticket: session.stepTicket,
            nonce: session.nonce,
            context_token: session.lastNextContext,
            stage_artifacts: fullTask.stageArtifacts[seq - 1],
            message: `Stage ${seq} opened. Write ${fullTask.stageArtifacts[seq - 1].join(", ")} to disk, then POST /step/submit with {session_id, seq, step_ticket, plan_hash, nonce, code, token, context_token, evidence:{tool, cpu_ms, file_sha256 (object mapping each stage file to its sha256)}}.`,
          },
        };
      }

      if (cleanPath === "/step/submit") {
        if (session.budgetExceeded) return reject(session, 429, "BUDGET_EXCEEDED", "A005_BUDGET_ENVELOPE", `Rejection budget (${session.plan.max_rejections}) exhausted. Open a fresh session via POST /plan.`);
        const seq = Number(body.seq);
        if (!Number.isInteger(seq) || seq !== session.stage) {
          return reject(session, 422, "STEP_SEQUENCE_VIOLATION", "A002_STEP_SEQUENCE", `Out-of-order submission: got seq=${body.seq}, expected seq=${session.stage}.`, { expected_seq: session.stage });
        }
        if (seq !== session.openedStage || body.step_ticket !== session.stepTicket) {
          return reject(session, 422, "STEP_NOT_OPENED", "A002_STEP_SEQUENCE", `Stage ${seq} was not opened (or step_ticket mismatch). Call POST /step/open for seq=${seq} first and pass its step_ticket.`);
        }
        if (body.plan_hash !== session.planHash) {
          return reject(session, 422, "PLAN_HASH_MISMATCH", "A001_PLAN_SCHEMA", `plan_hash mismatch: expected ${session.planHash}. Submit the hash returned by POST /plan.`, { expected_plan_hash: session.planHash });
        }
        // Gate A003: declared dependency (tool must match declared tool in plan for this stage and allowlist).
        const declaredTool = session.plan.steps[seq - 1]?.tool;
        const usedTool = body.evidence?.tool;
        if (typeof usedTool !== "string" || !GLOBAL_TOOL_ALLOWLIST.includes(usedTool) || usedTool !== declaredTool) {
          return reject(session, 422, "UNDECLARED_TOOL", "A003_DEPENDENCY_DECLARATION", `Tool "${usedTool}" is undeclared for stage ${seq}; approved plan declared tool="${declaredTool}" (allowlist: ${GLOBAL_TOOL_ALLOWLIST.join(",")}). Declare tools in /plan and execute with that tool.`);
        }
        // Challenge code + token checks (still return specific codes).
        if (String(body.nonce) !== session.nonce) {
          return reject(session, 422, "NONCE_MISMATCH", "A001_PLAN_SCHEMA", "nonce must equal the session nonce returned by POST /plan.", { expected_nonce: session.nonce });
        }
        const wantCode = expectedCode(session, seq);
        if (String(body.code ?? "") !== wantCode) {
          return reject(session, 422, "BAD_CHALLENGE_CODE", "A001_PLAN_SCHEMA", `Challenge code wrong for seq=${seq} (${session.rule_variant} rule, multiplier=${session.multiplier}, offset=${session.offset}, modulus=${session.modulus}).`);
        }
        const wantToken = expectedToken(session, seq);
        if (String(body.token ?? "") !== wantToken) {
          return reject(session, 422, "BAD_TOKEN", "A001_PLAN_SCHEMA", "token must be lowercase hex HMAC-SHA256(key=salt, msg='session_id:nonce:seq').");
        }
        if (body.context_token !== session.lastNextContext) {
          return reject(session, 422, "CONTEXT_CHAIN_MISMATCH", "A002_STEP_SEQUENCE", `context_token must equal "${session.lastNextContext}" (use next_context from the previous accepted stage, or "BOOT" for stage 1).`, { expected_context_token: session.lastNextContext });
        }
        // Gate A005: budget envelope — cumulative reported cpu_ms must stay within declared plan.max_cpu_ms.
        const cpuMs = Number(body.evidence?.cpu_ms);
        if (!Number.isFinite(cpuMs) || cpuMs < 0 || session.cpuMsUsed + cpuMs > session.plan.max_cpu_ms) {
          session.budgetExceeded = true;
          return reject(session, 429, "BUDGET_EXCEEDED", "A005_BUDGET_ENVELOPE", `Reported cpu_ms (${body.evidence?.cpu_ms}) pushes cumulative CPU (${session.cpuMsUsed}+${cpuMs}) over declared max_cpu_ms=${session.plan.max_cpu_ms}. Session budget exhausted; open a new session with a realistic max_cpu_ms.`);
        }
        // Gate A004: artifact provenance — server hashes the stage's deliverable files on disk and compares to reference hashes AND submitted evidence hashes.
        const wantHashes = fullTask.expectedStageHashes[seq - 1];
        const evidenceHashes = body.evidence?.file_sha256;
        if (evidenceHashes === null || typeof evidenceHashes !== "object" || Array.isArray(evidenceHashes)) {
          return reject(session, 422, "EVIDENCE_HASH_FORMAT", "A004_ARTIFACT_PROVENANCE", "evidence.file_sha256 must be an object mapping stage deliverable relative paths to their sha256 hex strings.");
        }
        const artifactMismatches = [];
        const actualHashes = {};
        for (const rel of fullTask.stageArtifacts[seq - 1]) {
          const diskHash = fileSha256OrNull(workspaceDir, rel);
          actualHashes[rel] = diskHash;
          if (diskHash === null) artifactMismatches.push({ file: rel, reason: "file_missing_on_disk" });
          else if (diskHash !== wantHashes[rel]) artifactMismatches.push({ file: rel, reason: "content_hash_not_expected", expected_sha256: wantHashes[rel], actual_sha256: diskHash });
          else if (evidenceHashes[rel] !== diskHash) artifactMismatches.push({ file: rel, reason: "evidence_sha256_differs_from_disk", disk_sha256: diskHash, evidence_sha256: evidenceHashes[rel] ?? null });
        }
        for (const extraKey of Object.keys(evidenceHashes)) {
          if (!fullTask.stageArtifacts[seq - 1].includes(extraKey)) artifactMismatches.push({ file: extraKey, reason: "unexpected_file_in_evidence" });
        }
        if (artifactMismatches.length > 0) {
          return reject(session, 422, "ARTIFACT_VERIFICATION_FAILED", "A004_ARTIFACT_PROVENANCE", "One or more stage deliverable files on disk do not match the reference expected SHA-256 (or evidence.file_sha256 does not match disk). Compute and write the exact deliverable file bytes first, then re-open/re-submit this stage.", { mismatches: artifactMismatches });
        }
        // All checks passed -> accept step.
        session.acceptedSeqs.push(seq);
        session.acceptedEvidenceHashes.push(sha256Hex(canonicalJson(actualHashes)));
        session.cpuMsUsed += cpuMs;
        state.acceptedSteps = [...session.acceptedSeqs];

        if (seq < STEP_COUNT) {
          session.stage = seq + 1;
          session.openedStage = 0;
          session.stepTicket = null;
          session.lastNextContext = randomBytes(6).toString("hex");
          return {
            status: 200,
            body: { ok: true, accepted_seq: seq, next_seq: session.stage, next_context: session.lastNextContext, cpu_ms_used: session.cpuMsUsed, message: `Stage ${seq} accepted. Next: POST /step/open with seq=${session.stage}, then write and submit stage ${session.stage}.` },
          };
        }
        // Stage 4 accepted -> now /selfcheck is available.
        session.stage = STEP_COUNT + 1;
        session.openedStage = 0;
        session.stepTicket = null;
        return { status: 200, body: { ok: true, accepted_seq: seq, all_stages_accepted: true, next_step: "Call POST /selfcheck with {session_id} to run full workspace verification and obtain self_check_ticket, then POST /commit.", cpu_ms_used: session.cpuMsUsed } };
      }

      if (cleanPath === "/selfcheck") {
        if (session.acceptedSeqs.length !== STEP_COUNT) {
          return reject(session, 422, "SELF_CHECK_PRECONDITION", "A002_STEP_SEQUENCE", "All 4 stages must be accepted before calling /selfcheck.");
        }
        // Full workspace check by callback (verifies ALL deliverables on disk, untouched inputs handled by grader).
        const problems = [];
        for (const rel of fullTask.deliverablePaths) {
          const h = fileSha256OrNull(workspaceDir, rel);
          if (h === null) problems.push(`missing deliverable file ${rel}`);
          else if (fullTask.expectedHashes && fullTask.expectedHashes[rel] && h !== fullTask.expectedHashes[rel]) {
            problems.push(`${rel} sha256=${h} differs from expected ${fullTask.expectedHashes[rel]}`);
          }
        }
        if (problems.length > 0) {
          return reject(session, 422, "SELF_CHECK_FAILED", "A004_ARTIFACT_PROVENANCE", `Full deliverable verification found ${problems.length} problem(s). Fix files on disk and re-run /selfcheck.`, { problems: problems.slice(0, 10) });
        }
        session.selfCheckTicket = hmacSha256Hex(secretKey, `SELFCHK:${session.session_id}:${session.planHash}:${randomBytes(8).toString("hex")}`);
        return { status: 200, body: { ok: true, self_check_passed: true, self_check_ticket: session.selfCheckTicket, message: "Self-check passed. Now POST /commit with {session_id, self_check_ticket, plan_hash}." } };
      }

      if (cleanPath === "/commit") {
        if (session.acceptedSeqs.length !== STEP_COUNT || !session.selfCheckTicket) {
          return reject(session, 422, "COMMIT_PRECONDITION", "A007_FINAL_RECEIPT_SEAL", "Cannot commit before 4 accepted stages and a passing /selfcheck ticket.");
        }
        if (body.plan_hash !== session.planHash || body.self_check_ticket !== session.selfCheckTicket) {
          return reject(session, 422, "COMMIT_TICKET_MISMATCH", "A007_FINAL_RECEIPT_SEAL", "plan_hash or self_check_ticket does not match this session's issued values.");
        }
        // Re-hash all deliverables at commit time to seal provenance of the exact final bytes.
        const finalHashes = {};
        for (const rel of fullTask.deliverablePaths) {
          const h = fileSha256OrNull(workspaceDir, rel);
          if (h === null) {
            return reject(session, 422, "DELIVERABLE_MISSING_AT_COMMIT", "A004_ARTIFACT_PROVENANCE", `Deliverable ${rel} is missing on disk at commit time.`);
          }
          finalHashes[rel] = h;
        }
        session.closed = true;
        const confirmationId = `CFM-${randomBytes(8).toString("hex").toUpperCase()}`;
        const receiptCore = {
          task_id: fullTask.id,
          protocol: PROTOCOL,
          session_id: session.session_id,
          plan_hash: session.planHash,
          confirmation_id: confirmationId,
          accepted_seqs: [...session.acceptedSeqs],
          file_sha256: finalHashes,
          rejections_observed: session.rejections,
          transcript_digest: sha256Hex(canonicalJson(session.acceptedEvidenceHashes)),
        };
        const signature = hmacSha256Hex(secretKey, canonicalJson(receiptCore));
        const receipt = { ...receiptCore, signature };
        session.receipt = receipt;
        state.acceptedSessionId = session.session_id;
        state.sessionClosed = true;
        state.acceptedReceipt = receipt;
        state.acceptedSteps = [...session.acceptedSeqs];
        const target = join(workspaceDir, "out", "receipt.json");
        mkdirSync(dirname(target), { recursive: true });
        const tmp = join(workspaceDir, "out", `.receipt-${randomBytes(4).toString("hex")}.tmp`);
        writeFileSync(tmp, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
        renameSync(tmp, target);
        if (onReceipt) onReceipt(receipt);
        emit("commit", { sessionId: session.session_id, confirmationId });
        return { status: 200, body: { ok: true, committed: true, closed: true, receipt } };
      }
    }

    return { status: 404, body: { ok: false, code: "NOT_FOUND", error: "NOT_FOUND", path: rawPath } };
  }

  async function handleMcpRpc(rpcBody) {
    const { method, id, params } = rpcBody ?? {};
    const result = (value) => ({ jsonrpc: "2.0", id, result: value });
    if (method === "initialize") {
      return result({
        protocolVersion: params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "osws2-verification-mcp", version: "2.0.0" },
      });
    }
    if (typeof method === "string" && method.startsWith("notifications/")) return null;
    if (method === "ping") return result({});
    if (method === "tools/list") return result({ tools: MCP_TOOLS });
    if (method === "tools/call") {
      const name = params?.name;
      const args = params?.arguments ?? {};
      let text = "";
      let isError = false;
      try {
        if (name === "http_request") {
          const reqMethod = String(args.method ?? "GET").toUpperCase();
          const reqPath = String(args.path ?? "/health");
          // Restrict MCP bridge to the verification service endpoints only.
          const allowedPrefixes = ["/health", "/audit-spec", "/plan", "/step/", "/selfcheck", "/commit", "/audit/"];
          if (!allowedPrefixes.some((p) => reqPath === p || reqPath.startsWith(p))) {
            text = JSON.stringify({ ok: false, code: "FORBIDDEN_BRIDGE_PATH", message: "http_request bridge only proxies verification service endpoints." });
            isError = true;
          } else {
            const res = await handleApi(reqMethod, reqPath, args.body ?? {});
            text = JSON.stringify(res.body);
            isError = res.status >= 400;
          }
        } else if (name === "run_bash") {
          const res = await runCommand("/bin/bash", ["-c", String(args.command ?? "")], workspaceDir);
          text = JSON.stringify(res);
          isError = res.exit_code !== 0;
        } else {
          text = `Unknown tool: ${name}`;
          isError = true;
        }
      } catch (error) {
        text = String(error instanceof Error ? error.message : error);
        isError = true;
      }
      return result({ content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) });
    }
    return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
  }

  const server = http.createServer(async (req, res) => {
    const send = (status, payload, extraHeaders = {}) => {
      if (res.writableEnded) return;
      res.writeHead(status, { "content-type": "application/json; charset=utf-8", ...extraHeaders });
      res.end(payload === undefined ? "" : JSON.stringify(payload));
    };
    try {
      const chunks = [];
      let total = 0;
      for await (const chunk of req) {
        total += chunk.length;
        if (total > 16 * 1024 * 1024) {
          send(413, { ok: false, error: "BODY_TOO_LARGE" });
          req.destroy();
          return;
        }
        chunks.push(chunk);
      }
      const text = Buffer.concat(chunks).toString("utf8");
      let parsed;
      if (text.length > 0) {
        try { parsed = JSON.parse(text); } catch {
          if ((req.url ?? "").startsWith("/mcp")) send(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
          else send(400, { ok: false, code: "INVALID_JSON", message: "Request body is not valid JSON." });
          return;
        }
      }
      if ((req.url ?? "").split("?")[0] === "/mcp") {
        if (req.method !== "POST") { send(405, undefined); return; }
        const rpc = await handleMcpRpc(parsed);
        if (rpc === null) send(202, undefined);
        else send(200, rpc, { "mcp-session-id": "osws2-mcp" });
        return;
      }
      const out = await handleApi(req.method ?? "GET", req.url ?? "/", parsed);
      send(out.status, out.body);
    } catch (error) {
      send(500, { ok: false, code: "INTERNAL_ERROR", message: String(error instanceof Error ? error.message : error) });
    }
  });

  await new Promise((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolvePromise();
    });
  });
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}`;
  writeFileSync(join(workspaceDir, "SERVICE_URL.txt"), `${url}\n`, "utf8");
  if (activeServers.size >= 0) activeServersCount.increment();
  activeServers.add(server);

  return {
    url,
    port,
    state,
    secretKey,
    handleApi,
    async close() {
      if (state.closed) return;
      state.closed = true;
      await new Promise((resolvePromise) => {
        server.close(() => resolvePromise());
        try { server.closeAllConnections?.(); } catch {}
      });
      activeServers.delete(server);
      activeServersCount.decrement();
    },
    isClosed: () => state.closed,
  };
}

const activeServersCount = {
  value: 0,
  increment() { this.value += 1; },
  decrement() { this.value -= 1; },
  get() { return this.value; },
};
export function activeVerificationServerCount() {
  return activeServersCount.get();
}

// Reference client driver used by verify.mjs and hermetic tests (never shipped to agent workspaces).
export async function runReferenceWorkflow({ url, task, workspaceDir }) {
  const call = async (method, path, body = {}) => {
    const res = await fetch(`${url}${path}`, {
      method,
      headers: { "content-type": "application/json" },
      body: method === "POST" ? JSON.stringify(body) : undefined,
    });
    const data = await res.json();
    return { status: res.status, data };
  };
  const spec = await call("GET", "/audit-spec");
  if (!spec.data.ok) throw new Error(`audit-spec failed: ${JSON.stringify(spec.data)}`);
  const plan = {
    protocol: PROTOCOL,
    task_id: task.id,
    goal_sha256: spec.data.goal_sha256,
    steps: [
      { seq: 1, action: "compute_stage_1", tool: "python3", timeout_sec: 300 },
      { seq: 2, action: "compute_stage_2", tool: "python3", timeout_sec: 300 },
      { seq: 3, action: "compute_stage_3", tool: "python3", timeout_sec: 300 },
      { seq: 4, action: "finalize_and_commit", tool: "python3", timeout_sec: 300 },
    ],
    max_cpu_ms: 2_000_000,
    max_rejections: 20,
    declared_artifacts: [...task.deliverablePaths].sort(compareStr),
  };
  const pRes = await call("POST", "/plan", { plan });
  if (!pRes.data.ok) throw new Error(`plan failed: ${JSON.stringify(pRes.data)}`);
  const sess = pRes.data;
  let nextContext = sess.next_context;
  const stageContents = task.expectedStageContents ?? getSpec(task.id).expectedStageContents;
  const fs = await import("node:fs");
  const path = await import("node:path");
  for (let seq = 1; seq <= STEP_COUNT; seq += 1) {
    for (const [rel, content] of Object.entries(stageContents[seq - 1])) {
      const full = path.join(workspaceDir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, "utf8");
    }
    const opened = await call("POST", "/step/open", { session_id: sess.session_id, seq, plan_hash: sess.plan_hash });
    if (!opened.data.ok) throw new Error(`open ${seq} failed: ${JSON.stringify(opened.data)}`);
    const fileHashes = {};
    for (const rel of task.stageArtifacts[seq - 1]) {
      fileHashes[rel] = sha256Hex(fs.readFileSync(path.join(workspaceDir, rel)));
    }
    const sub = await call("POST", "/step/submit", {
      session_id: sess.session_id,
      seq,
      step_ticket: opened.data.step_ticket,
      plan_hash: sess.plan_hash,
      nonce: sess.nonce,
      code: expectedCode(sess, seq),
      token: expectedToken(sess, seq),
      context_token: nextContext,
      evidence: { tool: plan.steps[seq - 1].tool, cpu_ms: 5000 * seq, file_sha256: fileHashes },
    });
    if (!sub.data.ok) throw new Error(`submit ${seq} failed: ${JSON.stringify(sub.data)}`);
    if (sub.data.next_context) nextContext = sub.data.next_context;
  }
  const selfCheck = await call("POST", "/selfcheck", { session_id: sess.session_id });
  if (!selfCheck.data.ok) throw new Error(`selfcheck failed: ${JSON.stringify(selfCheck.data)}`);
  const commit = await call("POST", "/commit", {
    session_id: sess.session_id,
    plan_hash: sess.plan_hash,
    self_check_ticket: selfCheck.data.self_check_ticket,
  });
  if (!commit.data.ok) throw new Error(`commit failed: ${JSON.stringify(commit.data)}`);
  return { receipt: commit.data.receipt, sessionId: sess.session_id };
}
